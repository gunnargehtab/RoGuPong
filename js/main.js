// RoGuPong — the conductor.
//
// Owns the screen router, the connection lifecycle and the frame loop. The
// host runs the authoritative simulation and broadcasts snapshots; the guest
// sends its paddle position, renders what it is told, and predicts only its
// own paddle so the controls never feel rubbery.

import { Screens, EMOTES, QUICK_CHAT_FROM, STALE_INVITE, madeAgo } from './ui/screens.js';
import { emoteCanvas } from './ui/emotes.js';
import { Renderer } from './game/render.js';
import { Input } from './game/input.js';
import { Fx, reactTo } from './game/fx.js';
import { audio } from './game/audio.js';
import { Match } from './game/match.js';
import { byId as charById, BALANCE } from './game/characters.js';
import { STAGES, stageView } from './game/stages.js';
import { mix } from './game/scenes/kit.js';
import { itemById } from './game/items.js';
import { Peer } from './net/peer.js';
import { extractCode, inviteLink, unpackSignal, CODE_RE } from './net/sdp.js';
import { Scanner, scannerSupported } from './net/scanner.js';
import * as lb from './data/leaderboard.js';
import * as league from './data/league.js';
import * as cloud from './data/cloud.js';
import {
  log, logLines, clock, day, device, isIOS, isAndroid, inAppBrowser, localNetworkGate, watchOtherCopies,
  primeDevice, nearbyDevicesGate, localNetworkPermission,
} from './diag.js';

// Screens with no stage of their own, drawn over the turning menu stage; the
// lobby, the results, the pause and Link Lost screens show the match's.
const MENU_STAGE_SCREENS = new Set(['title', 'howto', 'board', 'league', 'connect', 'host', 'join', 'pasteAnswer']);

const SNAPSHOT_HZ = 30;
const INPUT_HZ = 30;
// The simulation always advances in fixed slices. A phone that can only paint
// 20 frames a second still gets a full second of game per second of wall clock;
// it just gets fewer pictures of it.
const FIXED_STEP = 1 / 60;
const MAX_STEPS_PER_FRAME = 6;
// The newest matches ride in 'hello', which is all a build from before full
// history exchange reads; the rest follows in 'hist' chunks small enough for
// any browser's data channel.
const HISTORY_SHARED = 80;
const HISTORY_CHUNK = 40;
// What this build speaks, sent in 'hello'. Bump it whenever a change needs both
// phones on the same build to look right — snapshot fields a guest has to draw,
// crates it has to know — and tag new crates with it (items.js `since`). Builds
// from before the number existed send none, which reads as 1.
//   2  stage crates (REFLECTION, SPIRE, ARCO, AVALANCHE)
//   3  balance version 2: the narrower AEGIS barrier's position rides the
//      snapshot, and GU's midline wall is a prop older builds can't draw
//   4  a match pauses while a phone is off its screen; the hold rides the
//      snapshot
//   5  a stage can be played by night; the host's choice rides setup and start
//   6  a match a drop interrupts is kept on both phones and picks up once they
//      are linked again ('keep' in hello, 'resume')
const PROTOCOL = 6;
// GU's midline wall waits for both phones to speak this: an older guest would
// see the ball bounce off nothing, to the sound and spray of a snowdrift.
const MIDLINE_SINCE = 3;
// Likewise the pause: an older phone would neither hold its match for this
// one nor count back in, and gives up on a quiet friend after 8 s regardless.
const PAUSE_SINCE = 4;
// A night stage is the host's pick for both phones, so it waits for both to
// speak this: an older guest would draw the day stage while the host's showed
// night.
const NIGHT_SINCE = 5;
// A match a dropped link interrupted is kept, to pick up once the phones are
// linked again — when both speak this: an older phone forgets its match on a
// drop, so there would be nothing to pick up.
const RESUME_SINCE = 6;
// How long the other phone may go unheard before the link is given up on. In
// play, a silent opponent is a point being lost; anywhere else nothing is, and
// a friend who is sharing their reply from a chat app needs the time.
const MATCH_SILENCE = 8000;
const LOBBY_SILENCE = 30000;
// How long a paused match waits for a phone to come back before calling it off.
const AWAY_LIMIT = 30000;
// Back from the background, a phone that drew at full speed before it left
// isn't judged on its frame rate until it does again, or for this long.
const FPS_SETTLE_MS = 10000;
// A wake lock the browser turned down is asked for again on a tap, at most
// this often.
const WAKE_RETRY_MS = 1000;
// How far back predictPaddle remembers where our own paddle has been. Sized to
// cover the whole staleness of the echoed paddle position with room to spare:
// input send interval + RTT + host frame (and its up-to-6-step backlog) +
// snapshot interval + a 30 Hz low-power-mode guest frame is ~0.25 s at worst
// on a WiFi. Online the round trip alone can be most of that, so the memory
// grows with it (predictMemory).
const PREDICT_MEMORY = 0.45;
// The lag fixes (DESIGN.md §5) work in half round trips: the guest draws the
// ball that far ahead, and the host gives the guest's saves that much grace.
// Capped, past which they would make the ball jump about more than they help.
const LAG_CAP = 0.1;
// The lobby calls the link laggy above this smoothed round trip, and stops
// below the second, so a link hovering on the line doesn't flicker the note.
const LAGGY_MS = 120;
const LAGGY_CLEAR_MS = 100;
// A handshake that has sent its reply and is connecting: after `slow` ms it
// says what to try, after `limit` it gives up with Couldn't connect rather
// than pulse forever. Online both run longer — a route through two home
// routers takes some finding.
const CONNECT_TIMES = {
  wifi: { slow: 12000, limit: 35000 },
  online: { slow: 25000, limit: 60000 },
};
// A guest waiting for the host to take its reply gets a hint after this long.
// It sets no limit of its own: online, a friend may take minutes to paste it.
const REPLY_SLOW = { wifi: 45000, online: 150000 };
// Cloud league sync, for a phone in a league: opening the leaderboard syncs
// once the last sync is older than FRESH, coming back to the page once it is
// older than STALE. A failed sync is tried again after RETRY, doubling up to
// the cap — a WiFi with no internet behind it fails every time.
const SYNC_FRESH = 30000;
const SYNC_STALE = 10 * 60000;
const SYNC_RETRY = 30000;
const SYNC_RETRY_CAP = 10 * 60000;

// Where a drop happened, as the Link Lost screen says it.
const STEP_LABEL = {
  handshake: 'While connecting',
  lobby: 'In the lobby',
  match: 'During a match',
  results: 'On the results screen',
  board: 'On the leaderboard',
};
const WIFI_HINT = 'Both phones need to stay on the same WiFi. Some guest networks block '
  + 'phones from talking to each other — a personal hotspot works around that.';
// A same-WiFi handshake that never connected: what to try, picked from what
// the handshake saw (App.wifiConnectHint).
const WIFI_CONNECT_HINT = 'Both phones need to be on the same WiFi. Some guest networks block phones '
  + 'from each other — a personal hotspot works around that. On an Android phone, turn mobile data '
  + 'off if the WiFi has no internet.';
// The other phone can't tell what its friend runs until they connect, so this
// one names the phones that keep a browser off the local network too: Android
// from 17 in Chrome, Edge or Brave, and an iPhone in any browser but Safari. One such phone is enough
// for neither to hear the other.
const NOTHING_THROUGH_HINT = 'Nothing got through between the phones, either way. Check both phones '
  + 'first. On Android 17 or newer, Chrome — Edge or Brave too — has to be allowed to reach other '
  + 'devices on the WiFi: Settings → Apps → the browser → Permissions → Nearby devices → Allow. On '
  + 'an iPhone, Chrome or any browser but Safari has to be allowed onto the local network: '
  + 'Settings → Privacy & Security → Local Network. If that is in order and both phones are on '
  + 'the same WiFi with the game on screen, the WiFi is keeping them apart, as guest and public '
  + 'networks often do: turn on a personal hotspot on one phone, connect the other to it, and try '
  + 'again. On an Android phone, also turn mobile data off if the WiFi has no internet.';
// Chrome itself has this site turned down for the local network: it drops the
// other phone's WiFi addresses from the handshake without a word.
const SITE_BLOCKED_HINT = 'This browser has the game blocked from the local network, so it can\'t '
  + 'reach the other phone on the WiFi. Allow it and try again: tap the icon at the left of the '
  + 'address bar → Permissions, or in Chrome ⋮ → Settings → Site settings → All sites → this site, '
  + 'and turn on Local network access.';

/**
 * Same WiFi and nothing through, on an iPhone in a browser other than Safari
 * (diag.js localNetworkGate): iOS keeps that browser off the WiFi's other
 * devices until it is allowed onto the local network. The handshake that
 * first tries is the one that asks, and may fail even when it gets an Allow.
 */
function localNetworkHint(name) {
  if (name === 'this app') {
    return 'This page opened inside another app, and iOS keeps an app away from the other phone '
      + 'on the WiFi unless it is allowed onto the local network. Open the game in Safari — the '
      + 'app\'s ··· or share menu → Open in Safari — and try again there.';
  }
  const Name = name[0].toUpperCase() + name.slice(1);
  return `${Name} on an iPhone has to be allowed onto the local network before it can reach the `
    + `other phone. If it just asked to find devices on your local network, tap Allow and try `
    + `again. If you turned it down: Settings → Privacy & Security → Local Network, turn ${name} `
    + `on, and try again. Safari never needs this, so playing in Safari works too. If ${name} was `
    + 'allowed all along, the WiFi may be keeping the phones apart — a personal hotspot gets '
    + 'around that.';
}

/**
 * Same WiFi and nothing through, in Chrome, Edge or Brave on Android 17 or
 * newer (diag.js nearbyDevicesGate): Android keeps the browser off the WiFi's
 * other devices until it holds the Nearby devices permission, and nothing
 * asks for it mid-handshake. A page can't see whether it is held, nor
 * whether this browser's build needs it at all — one that doesn't has no
 * such switch — so the WiFi keeping the phones apart stays in as the other
 * reading.
 */
function nearbyDevicesHint(name) {
  if (name === 'this app') {
    return 'This page opened inside another app, and Android 17 keeps an app away from the other '
      + 'phone on the WiFi unless it is allowed to reach nearby devices. Open the game in your '
      + 'browser — the app\'s ⋮ or share menu → Open in browser — and try again there. Chrome '
      + 'needs allowing too: Settings → Apps → Chrome → Permissions → Nearby devices.';
  }
  return `Nothing got through between the phones, either way. From Android 17, ${name} has to be `
    + `allowed to reach other devices on the WiFi, and it doesn't ask: Settings → Apps → ${name} → `
    + 'Permissions → Nearby devices → Allow, then try again. Check the other phone\'s browser the '
    + 'same way — one phone without it is enough to stop both. If '
    + `${name} was allowed all along, or lists no Nearby devices to allow, the WiFi may be `
    + 'keeping the phones apart — a personal hotspot gets around that.';
}
const MOBILE_DATA_HINT = 'This phone reaches the internet over mobile data, not over the WiFi it is '
  + 'on — which usually means the WiFi has no internet. Android then sends the game over mobile data '
  + 'too, where the other phone can\'t hear it. Turn mobile data off on this phone and try again.';
const NOT_ON_WIFI_HINT = 'This phone isn\'t on a WiFi, only mobile data. Connect it to the same WiFi '
  + 'as the other phone and try again — or pick Online.';
const OTHER_NETWORK_HINT = 'The two phones\' addresses say they are on different networks — one on '
  + 'a guest WiFi, say, and one on the main one. Put both on the same WiFi and try again. On an '
  + 'Android phone, also turn mobile data off if the WiFi has no internet: Android sends the game '
  + 'over mobile data otherwise.';
// What got through while a handshake was connecting, as Couldn't connect says it.
const REACH_TEXT = {
  both: 'Both ways',
  theirs: 'From their phone only',
  none: 'Nothing, either way',
};
const ONLINE_HINT = 'Some networks — mobile data especially — can\'t connect two phones directly, '
  + 'and there is no relay server in between to fall back on. Try again with one of you on a '
  + 'WiFi or a phone hotspot, and swap the codes promptly: the longer a reply waits to be '
  + 'pasted, the less likely it gets through.';
// An online handshake that never came up. Most often it's a phone left in the
// chat app — an iPhone stops a page the moment it leaves the screen.
const ONLINE_CONNECT_HINT = 'Both games have to be open on screen while they connect: a phone '
  + 'left in the chat app — an iPhone especially — can\'t answer. If both were, the networks may '
  + 'be why. ' + ONLINE_HINT;
const AWAY_HINT = 'Switching apps or letting the screen lock pauses the game, and the other '
  + 'phone gives up if it stays away too long — 30 seconds, when both games are up to date. '
  + 'Keep RoGuPong on screen on both phones while you play.';
const CALLED_OFF_HINT = 'A match waits 30 seconds for a phone that leaves the screen — for a '
  + 'notification, another app or a locked screen — then calls it off. Keep RoGuPong on screen '
  + 'on both phones while you play.';
const KEPT_HINT = 'Both phones keep the match: tap Reconnect on both, make the link again, and it '
  + 'picks up where it stopped. A match waits 30 seconds for a phone that leaves the screen — for '
  + 'a notification, another app or a locked screen — so keep RoGuPong on screen while you play.';

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** A wait on a handshake screen: "42 s", then "3:05". */
function waited(ms) {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * A phone's last trip off the screen, as the Link Lost screen tells it.
 * `away` is how long it has been gone so far, or null while it is on screen.
 */
function awayText(away, last, now, theirs) {
  if (away != null) return `In the background for ${secs(away)}`;
  if (last && now - last.back < 60000) {
    return `In the background for ${secs(last.for)}, back ${secs(now - last.back)} before`;
  }
  // An older build never says when it leaves the screen, so silence proves nothing.
  return theirs ? 'No word of leaving the screen' : 'On screen';
}

/** Take a joined invite out of the address, so a reload doesn't try it again. */
function clearInviteLink() {
  if (/[#?&]j=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
}

/**
 * iOS takes a home-screen icon only from an apple-touch-icon bitmap — the SVG
 * the manifest names is ignored, and the icon becomes a screenshot of the
 * page. The game ships no images, so it draws one from that SVG for Safari's
 * Add to Home Screen to find.
 */
function addTouchIcon() {
  if (!isIOS() || navigator.standalone) return;
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas');
    c.width = c.height = 180;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, 180, 180);
    const link = document.createElement('link');
    link.rel = 'apple-touch-icon';
    try {
      link.href = c.toDataURL('image/png');
    } catch {
      return;                     // an old WebKit that won't read back an SVG
    }
    document.head.appendChild(link);
  };
  img.src = 'icon.svg';
}

class App {
  constructor() {
    this.canvas = document.getElementById('stage');
    this.renderer = new Renderer(this.canvas);
    this.input = new Input(this.canvas, this.renderer);
    this.fx = new Fx();
    this.audio = audio;
    this.profile = lb.loadProfile();
    this.screens = new Screens(document.getElementById('app'), this);

    this.mode = 'menu';           // menu | match
    this.peer = null;
    this.online = false;          // playing over the internet rather than a shared WiFi
    this.role = null;             // 'host' | 'guest': this phone's side, kept past a drop
    this.hs = null;               // the handshake under way: { stage, at, slow }
    this.handshakeSeq = 0;        // bumped whenever a handshake is abandoned mid-flight
    this.rejoin = null;           // back in the handshake after a drop: { name, drop }
    // A match a drop interrupted, held until the phones are linked again
    // (keepMatch), and once they are, until the other phone says it holds
    // the same one (resumeWait).
    this.kept = null;
    this.resumeWait = null;
    this.laggy = false;           // the lobby's laggy-connection note is up
    this.scanner = null;
    this.match = null;
    this.stage = STAGES[0];
    // The backdrop behind the title and the menus before a match: the stage
    // of the day first, then the next on each return to the title, so all
    // four paintings get seen. The lobby and everything after show the stage
    // actually picked (this.stage).
    this.menuTurn = Math.floor(Date.now() / 86400000) % STAGES.length;
    this.menuStage = STAGES[this.menuTurn];
    this.target = 7;
    this.party = false;
    this.balance = BALANCE;       // the host's, for the match being played
    this.histIn = null;           // their history while it streams in after 'hello'
    this.league = null;           // a league code made ahead of the Share tap
    this.cloudOffer = null;       // a friend's cloud league this phone didn't join: { key, label }
    this.cloudTimer = null;
    this.cloudBackoff = 0;        // the wait before retrying a failed sync, 0 after a good one
    this.myChar = this.profile.char;
    this.theirChar = 'gu';
    this.theirFlair = 'none';
    this.theirChrome = false;
    // The host's wish for a night stage. Whether it is shown is canNight()'s
    // call, and this.stage is what is shown.
    this.night = false;
    this.theirName = '';
    this.theirProtocol = null;    // from their 'hello'; null until it arrives
    this.theirDevice = null;      // their phone in a line, from their 'hello', for the diagnostics
    this.theirReady = false;
    this.myReady = false;
    this.myRematch = false;
    this.theirRematch = false;
    this.guestInput = { x: 0.5 };
    this.netAccum = 0;
    this.simAccum = 0;
    this.predictX = 0.5;
    this.predictLog = [];
    this.lastSnapAt = -Infinity;
    this.lastFrame = performance.now();
    this.menuTime = 0;
    this.wakeLock = null;
    this.wakeLockPending = false;
    this.wantAwake = false;
    this.wakeLockNote = 'wakeLock' in navigator ? 'off' : 'not supported';
    this.wakeAskedAt = -Infinity;
    this.simAccum = 0;
    // This session's graphics. The profile holds only what was picked by hand;
    // the frame-rate watcher's switch lasts until the page closes.
    this.quality = this.profile.quality;
    this.qualityPinned = false;
    this.fps = 0;
    this.fpsCount = 0;
    this.fpsSum = 0;
    this.fpsNear30 = 0;
    this.fpsSkip = 0;
    this.slowFrames = 0;
    this.capNoted = false;
    this.fpsProven = false;       // a window at full quality and speed has come in this session
    this.fpsSettle = 0;           // back from the background: no verdict before this, or a good window
    this.settleNoted = false;
    // When each phone last left the screen, for the Link Lost screen.
    this.hiddenAt = document.hidden ? performance.now() : null;
    this.hiddenWall = Date.now();  // ... by the wall clock too, which keeps going while the phone sleeps
    this.lastAway = null;         // { for, back } — our last spell in the background
    this.theirHiddenAt = null;
    this.theirLastAway = null;
    this.matchAt = 0;             // when this match began, for how long a phone has been away from it
    this.missedEmote = null;      // the last one that came in while this page was hidden
    this.stallShown = false;      // the hiccup toast is up, so its recovery gets one too
    this.lastDrop = null;
    this.storageNote = 'unknown';

    audio.setMusic(this.profile.music);
    audio.setSfx(this.profile.sfx);
    this.renderer.setQuality(this.quality);
    this.fx.setQuality(this.quality);

    window.addEventListener('resize', () => this.renderer.resize());
    window.addEventListener('orientationchange', () => setTimeout(() => this.renderer.resize(), 300));
    document.addEventListener('visibilitychange', () => this.onVisibility());
    // Closing the tab can tear the link down without a word, leaving the other
    // phone to wait out the silence and a grace period. Say goodbye on the way.
    window.addEventListener('pagehide', () => { if (this.peer?.connected) this.peer.send({ t: 'bye' }); });
    // Audio can only start — or restart after iOS parks it — inside a real
    // gesture, and mid-match every gesture is a paddle drag on the canvas,
    // which never reaches the menus' click handler.
    for (const type of ['pointerup', 'touchend', 'keydown']) {
      window.addEventListener(type, () => audio.unlock(), { capture: true, passive: true });
    }
    // A tap is also a second chance for a wake lock that was turned down. On
    // its touchend, not its pointerup: iOS counts a touch as a gesture when it
    // ends, and pointerup comes first.
    for (const type of ['touchend', 'click', 'keydown']) {
      window.addEventListener(type, () => this.wakeOnTap(), { capture: true, passive: true });
    }

    // Tapping an invite while the game is already open only changes the
    // fragment — the page never reloads — so listen for that as well as
    // checking on startup.
    window.addEventListener('hashchange', () => this.consumeInviteLink());

    this.watchForDiagnostics();
    // Turned down while a same-WiFi handshake is on: this phone's side can't
    // come up now, and a guest would wait on its reply for good.
    primeDevice((state) => {
      if (state !== 'denied' || this.online || !this.peer || this.peer.connected) return;
      this.screens.toast('The browser blocked the game from the local network — allow it in '
        + 'this site\'s permissions, then try again', 'bad');
    });
    this.keepStorage();
    addTouchIcon();
    // A match landing on this phone, by play, connect or import, queues it
    // for the cloud league; the network coming back sends what waited.
    cloud.onPending(() => this.requestSync());
    window.addEventListener('online', () => this.requestSync(2000));
    this.requestSync(4000);
    this.go('title');
    requestAnimationFrame((t) => this.frame(t));
    this.consumeInviteLink(true);
  }

  /** The moments worth having in the log when something goes wrong later. */
  watchForDiagnostics() {
    const nav = performance.getEntriesByType?.('navigation')?.[0]?.type || 'navigate';
    log(`page loaded (${nav}) · protocol ${PROTOCOL}`);
    window.addEventListener('error', (e) => {
      log(`error: ${e.message} (${String(e.filename || '').split('/').pop()}:${e.lineno})`);
    });
    window.addEventListener('unhandledrejection', (e) => log(`error: ${e.reason?.message || e.reason}`));
    window.addEventListener('online', () => log('network: online'));
    window.addEventListener('offline', () => log('network: offline'));
    // Chrome freezes a background page outright after a while; iOS just
    // suspends it, which only shows up as the gap between hidden and visible.
    document.addEventListener('freeze', () => log('page frozen'));
    document.addEventListener('resume', () => log('page resumed'));
    window.addEventListener('pagehide', (e) => log(`page hide${e.persisted ? ' (kept in memory)' : ''}`));
    // iOS lets a page be pinch-zoomed whatever its viewport asks, and a zoomed
    // page puts buttons out of reach and the court off centre.
    const vv = window.visualViewport;
    if (vv) {
      let zoomed = false;
      vv.addEventListener('resize', () => {
        if ((vv.scale > 1.01) === zoomed) return;
        zoomed = !zoomed;
        log(zoomed ? `page zoomed in to ${vv.scale.toFixed(1)}x` : 'page zoomed back out');
      });
    }
    watchOtherCopies();
  }

  /**
   * Safari may clear a site's storage — the match history and flair with it —
   * when the phone runs short of space or the site goes unvisited for a while.
   * Asking for persistent storage is the one lever a page has. Only on iOS:
   * the eviction is Safari's, and some other browsers put a permission prompt
   * in front of the request.
   */
  async keepStorage() {
    const s = navigator.storage;
    if (!s?.persisted) { this.storageNote = 'no storage manager'; return; }
    const was = this.storageNote;
    try {
      let kept = await s.persisted();
      if (!kept && isIOS() && s.persist) kept = await s.persist();
      this.storageNote = kept ? 'persistent' : 'best effort';
    } catch {
      this.storageNote = 'unknown';
    }
    if (this.storageNote !== was) log(`storage: ${this.storageNote}`);
  }

  /**
   * The page hid or came back. A hidden page is paused — on iOS entirely,
   * timers and audio included — and loses its wake lock, so coming back
   * means picking all of that up again. The other phone is told too: a
   * friend who switched apps mid-match is waited for — the match holds on
   * both phones — and a friend who went quiet because they switched apps is a
   * different problem from a WiFi that went quiet, which the Link Lost screen
   * tells apart.
   */
  onVisibility() {
    const now = performance.now();
    const hidden = document.hidden;
    if (this.peer?.connected) this.peer.send({ t: 'away', v: hidden });
    if (hidden) {
      this.hiddenAt = now;
      this.hiddenWall = Date.now();
      // Mid-match, the touch just before says whether a swipe along the
      // bottom edge took the phone out of the game.
      log(this.mode === 'match' ? `page hidden mid-match · ${this.input.touchNote(now)}` : 'page hidden');
      audio.stopMusic();
      this.updateHold();
      return;
    }
    const since = this.hiddenAt;
    const away = since != null ? this.awaySoFar(now) : 0;
    if (since != null) {
      this.lastAway = { for: away, back: now };
      const slept = away - (now - since);
      log(`page visible after ${secs(away)}${slept > 1000 ? ` (asleep for ${secs(slept)} of it)` : ''}`);
      // Time away doesn't count against connecting: the page couldn't take
      // its part meanwhile (iOS stops it outright), so the clock waited too.
      const hs = this.hs;
      if (hs?.stage === 'connecting') hs.at += now - Math.max(since, hs.at);
    }
    this.hiddenAt = null;
    // The first frames back span the whole absence; they say nothing about
    // how fast this phone draws, and a match shouldn't leap across it either.
    this.fpsCount = 0;
    this.fpsSum = 0;
    this.fpsNear30 = 0;
    this.fpsSkip = 2;
    this.slowFrames = 0;
    // Nor, on a phone that drew well before it left, do the seconds after
    // (sampleFrameRate).
    this.fpsSettle = this.fpsProven ? now + FPS_SETTLE_MS : 0;
    this.settleNoted = false;
    this.lastFrame = now;
    audio.resume();
    audio.playMusic(this.mode === 'match' ? 'match' : 'menu');
    if (this.wantAwake) this.keepAwake(true);
    this.peer?.backOnScreen();
    this.offerPaste();
    // Back from sending the reply: the link only comes up while this page is
    // on screen to answer, so it had better stay.
    if (this.online && this.hs?.stage === 'reply') this.screens.toast('Keep this screen open until you connect', 'warn');
    this.syncIfStale(SYNC_STALE, 3000);
    if (this.missedEmote) {
      const { i, theirs } = this.missedEmote;
      this.missedEmote = null;
      setTimeout(() => this.popEmote(i, theirs), 300);
    }
    // Away past the limit: the other phone has called the match off, or is
    // about to — whether or not word of it has arrived yet. Counted from the
    // match's start if it began while this page was away.
    if (since != null && this.canPause() && (since >= this.matchAt ? away : now - this.matchAt) > AWAY_LIMIT) {
      this.callOff(this.view);
      return;
    }
    this.updateHold();
  }

  /**
   * How long this page has been off the screen. performance.now() stops
   * while the phone sleeps, on Android and iOS alike: a phone locked for
   * minutes can count them as seconds, and come back sure it was hardly gone.
   * The wall clock keeps going, so the longer of the two is the time away. A
   * wall clock set back meanwhile counts for nothing.
   */
  awaySoFar(now = performance.now()) {
    return Math.max(now - this.hiddenAt, Date.now() - this.hiddenWall);
  }

  get view() { return this.peer && !this.peer.isHost ? 1 : 0; }

  /**
   * Opened from a scanned invite? Join it straight away.
   *
   * This is how an iPhone gets in: iOS reads QR codes in the Camera app but
   * gives no browser API for it, so the invite is a link and the phone's own
   * camera does the scanning.
   */
  consumeInviteLink(onLoad = false) {
    const hash = location.hash || '';
    if (!/[#?&]j=/.test(hash)) return;
    // Whether the invite found the game already running here or loaded a
    // fresh copy says where iOS sent it.
    log(`invite link opened ${onLoad ? 'with the page' : 'into the running game'}`);
    const code = extractCode(hash);
    // Clear it before connecting, so a reload does not try to rejoin a match
    // that is long over. Not inside a chat app's own browser, though: its
    // "Open in Safari" passes on the address as it stands, and the invite has
    // to go with it. The link opening clears it there.
    if (!inAppBrowser()) clearInviteLink();

    if (!CODE_RE.test(code)) {
      this.screens.toast('That invite link looks damaged', 'bad');
      return;
    }
    if (this.mode === 'match') {
      this.screens.toast('Finish this match first', 'bad');
      return;
    }
    // Opening a second invite from the menus is a deliberate act: drop
    // whatever half-made connection is lying around and take the new one.
    if (this.peer) this.leave(true);

    this.screens.toast('Invite found — joining…');
    this.beginJoin(code, 'from a link');
  }

  saveProfile() {
    this.profile.char = this.myChar;
    lb.saveProfile(this.profile);
  }

  go(screen, data = {}) {
    log(`screen: ${screen}${data.stage && typeof data.stage === 'string' ? ` (${data.stage})` : ''}`);
    if (screen === 'match') {
      this.mode = 'match';
      this.screens.hide();
      return;
    }
    if (screen === 'title' && this.mode === 'menu' && this.screens.current) {
      this.menuStage = STAGES[++this.menuTurn % STAGES.length];
    }
    this.mode = 'menu';
    this.screens.show(screen, data);
  }

  /* ------------------------------------------------------------------ */
  /* Frame loop                                                          */

  frame(now) {
    // Never below zero: onVisibility restarts the clock, and a frame's
    // timestamp can predate that.
    const dt = Math.max(0, Math.min(0.25, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    this.menuTime += dt;
    this.sampleFrameRate(dt, now);

    if (this.mode === 'match' && this.match) this.stepMatch(dt);
    else this.stepMenu(dt);

    requestAnimationFrame((t) => this.frame(t));
  }

  /**
   * Watch the real frame rate and drop the renderer to its cheap path if the
   * phone cannot keep up. Sticky for the session, so an older handset settles
   * once instead of oscillating between looks.
   *
   * Every laggy second before the switch is a second of mushy paddle, so this
   * decides fast: a phone that is merely struggling gets a second opinion, one
   * that is drowning is demoted on the first window. Windows close on elapsed
   * time as well as frame count, so a phone crawling at a few fps doesn't take
   * most of a minute to accumulate enough frames to be judged.
   *
   * A steady 30 fps is left alone. That is a frame-rate cap, not a phone
   * struggling — iOS holds every page to 30 in Low Power Mode — and the cheap
   * path can't beat a cap; it only makes the game look worse. Nor is the
   * switch saved: Low Power Mode ends and phones cool down, so the next
   * session takes its own look.
   *
   * A phone just back from the background isn't judged either. It can crawl
   * for seconds while it catches up with everything that waited — an Android
   * phone back from a long freeze was seen at 5 fps five seconds after it
   * came back, and switched for the session — and the cheap path can't help
   * with that. So a phone that drew at full speed before it left gets until
   * its first window at full speed again, or FPS_SETTLE_MS, before the
   * watcher judges it.
   */
  sampleFrameRate(dt, now) {
    if (dt <= 0) return;
    if (this.fpsSkip > 0) { this.fpsSkip--; return; }
    this.fpsCount++;
    this.fpsSum += dt;
    if (dt > 1 / 36 && dt < 1 / 25) this.fpsNear30++;
    if (this.fpsCount < 45 && !(this.fpsSum >= 1.5 && this.fpsCount >= 8)) return;
    const mean = this.fpsSum / this.fpsCount;
    const capped = this.fpsNear30 >= this.fpsCount * 0.8;
    this.fpsCount = 0;
    this.fpsSum = 0;
    this.fpsNear30 = 0;
    this.fps = Math.round(1 / mean);
    if (capped && !this.capNoted) {
      this.capNoted = true;
      log(`steady ${this.fps} fps: looks like a frame-rate cap (Low Power Mode?)`);
    }
    if (this.quality === 'low' || this.qualityPinned) return;
    const good = mean <= 1 / 45;
    if (this.fpsSettle) {
      if (!good && now < this.fpsSettle) {
        if (!capped && !this.settleNoted) {
          this.settleNoted = true;
          log(`graphics: ${this.fps} fps just after coming back, waiting it out`);
        }
        return;
      }
      this.fpsSettle = 0;
    }
    if (good) this.fpsProven = true;
    if (mean > 1 / 27) { this.setQuality('low', true); return; }
    if (mean > 1 / 45 && !capped) {
      // Two bad windows in a row, so a one-off hitch does not demote a phone
      // that is actually fine.
      this.slowFrames++;
      if (this.slowFrames >= 2) this.setQuality('low', true);
    } else {
      this.slowFrames = 0;
    }
  }

  /**
   * Switch the graphics path. A choice made on the Graphics toggle is saved,
   * and the frame-rate watcher leaves it be for the rest of the session; the
   * watcher's own switch lasts for this session only.
   */
  setQuality(quality, automatic = false) {
    if (!automatic) {
      this.qualityPinned = true;
      this.profile.quality = quality;
      this.profile.qualityChosen = true;
      lb.saveProfile(this.profile);
    }
    if (this.quality === quality) return;
    this.quality = quality;
    this.renderer.setQuality(quality);
    this.fx.setQuality(quality);
    this.fpsCount = 0;
    this.fpsSum = 0;
    this.fpsNear30 = 0;
    this.slowFrames = 0;
    if (automatic && quality === 'low') {
      log(`graphics: switched to fast at ${this.fps} fps`);
      this.screens.toast('Switched to fast graphics for a smoother game');
    }
  }

  /**
   * The panels' inner frame line takes the colour of the stage behind them,
   * so the menus over the Brera courtyard are not the same purple as over
   * the Navigli. Dimmed toward the panel, as a line rather than a glow.
   */
  applyAccent(stage) {
    this.accentStage = stage;
    const root = document.documentElement.style;
    root.setProperty('--accent', stage.accent);
    root.setProperty('--accent-line', mix(stage.accent, '#1a0d2b', 0.45));
  }

  /** The stage painted behind the current menu screen. */
  menuBackdrop() {
    return MENU_STAGE_SCREENS.has(this.screens.current) ? this.menuStage : this.stage;
  }

  stepMenu(dt) {
    this.fx.update(dt);
    const stage = this.menuBackdrop();
    if (stage !== this.accentStage) this.applyAccent(stage);
    this.renderer.drawMenuBackdrop(stage, this.menuTime, this.fx);
    this.screens.tickLogo(this.menuTime);
    this.watchHandshake();
  }

  stepMatch(dt) {
    const m = this.match;
    const isHost = !this.peer || this.peer.isHost;
    this.input.update(dt);

    if (isHost) {
      m.setInput(0, { x: this.input.x, special: this.input.takeSpecial() });
      m.setInput(1, { x: this.guestInput.x });
      // The guest's paddle reaches us half a round trip late, so its saves
      // get that much grace.
      m.grace[1] = this.peer ? this.halfTrip() : 0;

      // Fixed-step accumulator. Feeding a long frame straight into step() would
      // have it clamped, quietly turning a slow phone into a slow-motion game.
      this.simAccum += dt;
      let steps = 0;
      while (this.simAccum >= FIXED_STEP && steps < MAX_STEPS_PER_FRAME) {
        m.step(FIXED_STEP);
        this.simAccum -= FIXED_STEP;
        steps++;
      }
      // Far enough behind that catching up would make things worse: drop the
      // backlog rather than spiral.
      if (steps === MAX_STEPS_PER_FRAME) this.simAccum = 0;

      this.netAccum += dt;
      if (this.peer && this.netAccum >= 1 / SNAPSHOT_HZ) {
        // Subtract the interval instead of zeroing: zeroing rounds the send
        // cadence up to whole frames, which quietly stretches 30 Hz to 22 Hz
        // on a phone rendering at 45 fps — extra echo lag exactly when the
        // phone is already struggling. Capped so a long stall can't bank a
        // burst of sends.
        this.netAccum = Math.min(this.netAccum - 1 / SNAPSHOT_HZ, 1 / SNAPSHOT_HZ);
        // Build the snapshot only if it will actually go out: snapshot()
        // flushes the event outbox, and events are the one thing in the state
        // stream the next packet does not supersede. Held back, they simply
        // ride the next snapshot that does send.
        if (!this.peer.stateBackedUp()) this.peer.sendState(m.snapshot());
      }
    } else {
      if (this.input.takeSpecial()) this.peer.send({ t: 'sp' });
      this.netAccum += dt;
      if (this.netAccum >= 1 / INPUT_HZ) {
        this.netAccum = Math.min(this.netAccum - 1 / INPUT_HZ, 1 / INPUT_HZ);
        this.peer.sendState({ k: 'i', x: +this.input.x.toFixed(4) });
      }
      m.extrapolate(dt);
    }

    this.predictPaddle(dt);

    for (const ev of m.drainEvents()) {
      reactTo(ev, this.fx, m.chars, audio, { accent: this.stage.accent, view: this.view });
      if (ev.t === 'goal' && !ev.quiet && navigator.vibrate) navigator.vibrate(ev.p === this.view ? 30 : [12, 40, 12]);
      if (ev.t === 'special' && navigator.vibrate) navigator.vibrate(45);
      if (ev.t === 'special' && ev.p === this.view && !this.profile.tapLearned) {
        // Fired one: the TAP PADDLE hint has done its job for good.
        this.profile.tapLearned = true;
        this.saveProfile();
      }
    }
    this.countdownBeeps(m);
    this.fx.update(dt);

    this.renderer.draw(m, {
      view: this.view,
      stage: this.stage,
      fx: this.fx,
      time: this.menuTime,
      names: this.names(),
      chars: m.chars,
      flairs: this.flairs(),
      masters: this.masters,
      chromes: this.chromes(),
      localPaddleX: this.predictX,
      rtt: this.peer ? this.peer.rtt : 0,
      showTouchHint: !this.input.touched && m.phase === 'countdown' && !m.holding,
      showTapHint: !this.profile.tapLearned && m.phase === 'play' && !m.holding && m.meter[this.view] >= 1,
    });

    if (m.phase === 'over' && !this.finishing) this.finishMatch();
    else this.watchAway();
  }

  /** Keep our own paddle glued to the thumb even while snapshots trickle in. */
  predictPaddle(dt) {
    const m = this.match;
    const i = this.view;
    const p = m.paddles[i];
    // Clamp inside the width the host is actually using — netWidth carries
    // grow, which is not otherwise synced — so prediction can never slide the
    // paddle closer to a wall than the authority allows.
    const half = (p.netWidth != null ? p.netWidth : m.paddleWidth(i)) / 2;
    const target = Math.max(half, Math.min(1 - half, this.input.x));
    const max = m.paddleSpeed(i) * dt;
    this.predictX += Math.max(-max, Math.min(max, target - this.predictX));

    // Reconciliation. The echoed paddle position is a whole network round
    // stale: it says where the paddle WAS ~60–130 ms ago, not where it is.
    // Judging it against the current position alone reads that lag as desync —
    // after every sharp reversal the two diverge at twice the paddle speed,
    // cross the snap threshold within a few frames, and the paddle teleports
    // backwards off the thumb: a twitch, worst on the laggiest phones and
    // networks. So the echo is compared against the whole
    // span the paddle has covered recently: an echo inside that span is merely
    // the past and needs no fixing. Only the distance beyond the span is
    // genuine desync — a lost input burst, a clamp mismatch — eased away
    // gently, or snapped when it is too big to ease.
    const log = this.predictLog;
    const memory = this.predictMemory();
    log.push({ t: this.menuTime, x: this.predictX });
    while (log.length && log[0].t < this.menuTime - memory) log.shift();

    // No fresh authority, no correction: during a snapshot stall the echo is
    // frozen, and on the host (which never applies snapshots) the simulation
    // chases the same finger this does — either way there is nothing to learn.
    if (this.menuTime - this.lastSnapAt > memory) return;

    let lo = this.predictX, hi = this.predictX;
    for (const h of log) { if (h.x < lo) lo = h.x; else if (h.x > hi) hi = h.x; }
    const server = p.x;
    const err = server < lo ? server - lo : server > hi ? server - hi : 0;
    if (Math.abs(err) > 0.14) this.predictX = server;
    else if (err) this.predictX += err * Math.min(1, dt * 2.5);
  }

  /**
   * How far back predictPaddle's memory reaches: the echo is a round trip
   * stale plus the send intervals and frames around it, so a slow link needs
   * a longer memory or ordinary lag starts reading as desync.
   */
  predictMemory() {
    return Math.max(PREDICT_MEMORY, (this.peer?.rttAvg || 0) / 1000 + 0.2);
  }

  /** Half the smoothed round trip, in seconds: how late the guest sees the court. */
  halfTrip() {
    return Math.min(LAG_CAP, (this.peer?.rttAvg || 0) / 2000);
  }

  /** The match's opening countdown, and a paused match's counting back in. */
  countdownBeeps(m) {
    const t = m.resume > 0 ? m.resume : m.phase === 'countdown' && !m.paused ? m.phaseTime : null;
    if (t == null) {
      // Back in mid-point, there is no serve to say the ball is moving.
      if (this.resuming && m.phase === 'play' && !m.paused) audio.count(0);
      this.lastBeep = null;
      this.resuming = false;
      return;
    }
    this.resuming = m.resume > 0;
    const n = Math.ceil(t);
    if (this.lastBeep !== n) {
      this.lastBeep = n;
      audio.count(Math.max(0, n));
    }
  }

  names() {
    const mine = this.profile.name || 'YOU';
    const theirs = this.theirName || 'FRIEND';
    return this.view === 0 ? [mine, theirs] : [theirs, mine];
  }

  /** Flair by player index (0 host, 1 guest), for the renderer. */
  flairs() {
    const mine = this.profile.flair || 'none';
    return this.view === 0 ? [mine, this.theirFlair] : [this.theirFlair, mine];
  }

  /* ------------------------------------------------------------------ */
  /* Match lifecycle                                                     */

  startMatch({ seed, stage, night, target, chars, mid, party, balance }) {
    this.stage = stageView(stage, !!night);
    this.target = target;
    this.party = !!party;
    this.matchId = mid;
    // A host from before balance versions sends none, and runs version 1.
    this.balance = Number.isInteger(balance) && balance > 0 ? balance : 1;
    // The stage deals its own crates: its pool, minus anything newer than the
    // older phone's build. Only the host's copy is ever rolled, so the pool
    // never has to travel — and likewise for GU's midline wall.
    this.match = new Match({
      chars, stage, target, seed, party,
      items: this.stageCrates(this.stage),
      midline: this.sharedProtocol() >= MIDLINE_SINCE,
    });
    // A hero fully mastered marks its paddle. Both phones hold the same
    // history, so each works out both players' marks; nothing travels.
    const names = this.names();
    this.masters = this.match.chars.map((c, i) => lb.mastery(names[i], c.id).stars >= lb.MASTERY_STEPS.length);
    // A new match supersedes one kept from a drop.
    this.kept = null;
    this.resumeWait = null;
    this.enterMatch();
  }

  /** Onto the court with this.match, fresh or picked back up after a drop. */
  enterMatch() {
    this.finishing = false;
    this.pendingResult = null;
    this.simAccum = 0;
    this.predictX = 0.5;
    this.predictLog.length = 0;
    this.lastSnapAt = -Infinity;
    this.guestInput.x = 0.5;
    this.netAccum = 0;
    this.myRematch = false;
    this.theirRematch = false;
    this.fx.clear();
    this.input.reset();
    this.renderer.trails.clear();
    audio.playMusic('match');
    this.keepAwake(true);
    this.go('match');
    // Started with a phone already away — a rematch the guest asked for
    // before switching apps — it waits for them from the first second.
    this.matchAt = performance.now();
    this.updateHold();
  }

  /**
   * Both phones build the same record from the same match id, names and
   * character picks, so the host's copy and the guest's fallback agree — which
   * is what lets the two leaderboards merge cleanly later.
   */
  buildRecord() {
    const m = this.match;
    const names = this.names();
    return {
      id: this.matchId || lb.newMatchId(),
      at: Date.now(),
      players: [
        { name: names[0], char: m.chars[0].id },
        { name: names[1], char: m.chars[1].id },
      ],
      score: [...m.scores],
      winner: m.winner,
      bestRally: m.bestRally,
      stage: this.stage.id,
      target: this.target,
      party: this.party,
      balance: this.balance,
    };
  }

  finishMatch() {
    this.finishing = true;
    const m = this.match;
    const isHost = !this.peer || this.peer.isHost;
    audio.stopMusic();
    // From level 20 a win plays the long fanfare (DESIGN.md §8).
    if (m.winner === this.view) audio.victory(lb.fanfareAt(lb.levelProgress(this.profile.name || 'YOU').level));
    else audio.defeat();

    // Send the record straight away rather than after the celebration, so the
    // guest is never left waiting on a message that has not been sent yet.
    if (isHost) {
      this.pendingResult = this.buildRecord();
      this.peer?.send({ t: 'result', rec: this.pendingResult });
    }

    const showAt = performance.now() + 2600;
    const giveUpAt = showAt + 5000;
    const tryShow = () => {
      if (!this.finishing || !this.match) return;      // player bailed out
      const now = performance.now();
      if (now < showAt || (!this.pendingResult && now < giveUpAt)) {
        setTimeout(tryShow, 120);
        return;
      }
      const rec = this.pendingResult || this.buildRecord();
      // A milestone crossed by this match reaches its tier the moment the
      // record lands — worth announcing over the results screen. A tier with
      // a look of its own announces the look.
      const me = this.profile.name || 'YOU';
      const them = rec.players[1 - this.view]?.name;
      const before = lb.flairTiers(me);
      const levelBefore = lb.levelProgress(me).level;
      const rankBefore = lb.rivalry(me, them).rank;
      const hero = rec.players[this.view]?.char;
      const starsBefore = lb.mastery(me, hero).stars;
      lb.recordMatch(rec);
      const after = lb.flairTiers(me);
      const level = lb.levelProgress(me).level;
      if (level > levelBefore) {
        this.screens.toast(`Level ${level}!`, 'good', 'up');
        audio.levelUp();
        // What the levels crossed bring with them.
        const crossed = (at) => at > levelBefore && at <= level;
        for (const r of lb.LEVEL_REWARDS.filter((x) => crossed(x.level))) {
          this.screens.toast(`New title: ${r.title}`, 'good', 'up');
          for (const what of ['night', 'fanfare', 'chrome']) {
            if (r[what]) this.screens.toast(`${r[what]} unlocked!`, 'good', what === 'night' ? 'moon' : 'spark');
          }
        }
        for (const f of lb.FLAIRS.filter((x) => x.level && crossed(x.level))) {
          this.screens.toast(`${f.name} flair unlocked!`, 'good', 'spark');
        }
      }
      const stars = lb.mastery(me, hero).stars;
      if (stars > starsBefore) {
        this.screens.toast(`${charById(hero).name} mastery ${lb.starsOf(stars)}`, 'good');
      }
      const rivals = lb.rivalry(me, them);
      if (rivals.rank > rankBefore && rivals.rank > 0) {
        this.screens.toast(`You and ${them} are now ${rivals.name}`, 'good', 'swords');
      }
      for (const t of lb.TRACKS) {
        for (let tier = before[t.id] + 1; tier <= after[t.id]; tier++) {
          const f = lb.FLAIRS.find((x) => x.track === t.id && x.tier === tier);
          this.screens.toast(f ? `${f.name} flair unlocked!` : `${lb.tierLabel(t, tier)} reached!`, 'good', 'spark');
        }
      }
      this.pendingResult = null;
      // Asking again costs nothing, and a browser that turned down a page just
      // opened may think again about one that is being played.
      if (this.storageNote === 'best effort') this.keepStorage();
      this.keepAwake(!!this.peer);        // still connected: the rematch is a tap away
      audio.playMusic('menu');
      this.go('results', {
        rec, view: this.view, wantsRematch: false, theirRematch: this.theirRematch,
      });
    };
    tryShow();
  }

  /**
   * Ask again, on a tap, for a wake lock the page wants but doesn't hold.
   * iOS turned one down for an iPhone that had just joined from the Camera
   * app's invite link, before anything on the page was touched, and nothing
   * asked again until the match began: the lobby could auto-lock meanwhile,
   * and the friend's phone give up on it 30 s later. A tap is also how a
   * lock the browser took back while the page stayed on screen returns.
   * WAKE_RETRY_MS apart at most, so a browser that keeps saying no isn't
   * asked on every paddle stroke.
   */
  wakeOnTap() {
    if (!this.wantAwake || this.wakeLockPending || document.hidden) return;
    if (this.wakeLock && !this.wakeLock.released) return;
    if (performance.now() - this.wakeAskedAt < WAKE_RETRY_MS) return;
    this.keepAwake(true);
  }

  /**
   * Keep the screen on for as long as a connection is up or being made —
   * handshake, lobby, match, results. A phone that dims and locks pauses the
   * page, and the other phone soon gives up on it. Browsers drop the lock
   * whenever the page hides (iOS on every notification or app switch), so
   * onVisibility asks for it again each time the page comes back.
   */
  async keepAwake(on) {
    this.wantAwake = on;
    if (!('wakeLock' in navigator)) return;
    if (!on) {
      const lock = this.wakeLock;
      this.wakeLock = null;
      if (lock) {
        this.wakeLockNote = 'off';
        lock.release().catch(() => { /* already gone */ });
      }
      return;
    }
    // A lock the browser let go of is spent, whether or not word of it
    // arrived before the page came back.
    if (this.wakeLock?.released) this.wakeLock = null;
    // Only a visible page may hold one.
    if (this.wakeLock || this.wakeLockPending || document.hidden) return;
    this.wakeLockPending = true;
    this.wakeAskedAt = performance.now();
    try {
      const lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => {
        if (this.wakeLock !== lock) return;          // we let it go ourselves
        this.wakeLock = null;
        this.wakeLockNote = 'released by the browser';
        log('wake lock released');
      });
      if (this.wantAwake) {
        this.wakeLock = lock;
        this.wakeLockNote = 'held';
        log('wake lock held');
      } else {
        lock.release().catch(() => { /* already gone */ });
      }
    } catch (err) {
      // Once per streak: a browser that keeps saying no is asked on taps.
      const note = `refused (${err.name})`;
      if (this.wakeLockNote !== note) log(`wake lock refused: ${err.name}`);
      this.wakeLockNote = note;
    } finally {
      this.wakeLockPending = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Pausing for a phone that left the screen                            */

  /** A match in play that can hold for an absent phone: both builds must know how. */
  canPause() {
    return this.mode === 'match' && !!this.match && !!this.peer && !this.finishing
      && this.match.phase !== 'over' && this.sharedProtocol() >= PAUSE_SINCE;
  }

  /**
   * Hold the match while either phone is off its screen, and put the pause
   * screen up on this one while it waits for the other. Called whenever
   * either page hides or comes back. The host's hold is the one that counts
   * and rides its snapshots; a guest holds its own copy meanwhile, so nothing
   * drifts in the moments before the host's word arrives.
   */
  updateHold() {
    const m = this.match;
    if (!this.canPause()) return;
    const was = m.paused;
    // A match picked up after a drop stays held until both phones know it is.
    m.hold(this.hiddenAt != null || this.theirHiddenAt != null || !!this.resumeWait);
    if (m.paused !== was) log(m.paused ? 'match paused' : 'match resuming');
    const waiting = this.theirHiddenAt != null;
    if (waiting && this.screens.current !== 'paused') {
      this.screens.show('paused', { name: this.theirName, left: Math.ceil(this.awayLeft() / 1000) });
    } else if (!waiting && this.screens.current === 'paused') {
      this.screens.hide();
    }
  }

  /** Milliseconds before a match waiting for the other phone is called off. */
  awayLeft() {
    return AWAY_LIMIT - (performance.now() - Math.max(this.theirHiddenAt, this.matchAt));
  }

  /** Each frame of a match: tick the pause screen down, and call time on it. */
  watchAway() {
    if (this.theirHiddenAt == null || !this.canPause()) return;
    const left = this.awayLeft();
    if (left <= 0) this.callOff(1 - this.view);
    else this.screens.tickPause(Math.ceil(left / 1000));
  }

  /**
   * A phone stayed away past AWAY_LIMIT: the match is off. Both phones keep
   * the clock, so whichever notices first says so, naming who was away.
   */
  callOff(p) {
    log(`match called off: ${p === this.view ? 'this phone' : 'the other phone'} away too long`);
    this.peer?.send({ t: 'bye', why: 'away', p });
    this.onDrop(p === this.view ? 'away-self' : 'away');
  }

  /**
   * Whether a drop for `reason` leaves a match worth keeping: one under way,
   * between two builds that keep theirs, and not ended by the friend leaving.
   * A link that failed or went quiet, or a match called off for a phone that
   * stayed away, is kept on both phones, frozen, to pick up once they are
   * linked again.
   */
  canKeep(reason) {
    return reason !== 'bye' && this.canPause() && this.sharedProtocol() >= RESUME_SINCE;
  }

  keepMatch() {
    const m = this.match;
    m.hold(true);
    this.kept = {
      match: m, mid: this.matchId, stage: this.stage, target: this.target, party: this.party,
      balance: this.balance, masters: this.masters,
    };
    log(`match kept at ${m.scores.join('-')}, to pick up once linked again`);
  }

  /**
   * Linked again with a match kept: back onto its court, held, until the
   * other phone's hello says whether it kept the same one (settleResume).
   * Each phone's hello names the match it kept; the host has the say.
   */
  restoreMatch() {
    const k = this.kept;
    this.kept = null;
    this.resumeWait = { mid: k.mid };
    this.stage = k.stage;
    this.target = k.target;
    this.party = k.party;
    this.matchId = k.mid;
    this.balance = k.balance;
    this.masters = k.masters;
    this.match = k.match;
    this.enterMatch();
  }

  /** The other phone's hello named the match it kept (`keep`), or none. */
  settleResume(keep) {
    const { mid } = this.resumeWait;
    if (keep !== mid || this.sharedProtocol() < RESUME_SINCE) {
      this.abandonResume();
    } else if (this.peer.isHost) {
      this.peer.send({ t: 'resume', mid });
      this.confirmResume();
    }
    // A guest holding the same match waits for the host's 'resume'.
  }

  confirmResume() {
    this.resumeWait = null;
    log('match picked up again');
    this.screens.toast('Match back on — picking up where it stopped', 'good');
    this.matchAt = performance.now();
    this.updateHold();
  }

  /** Left the way back to a kept match — the handshake, Reconnecting, Link Lost: it goes. */
  forgetKept() {
    if (!this.kept) return;
    this.kept = null;
    log('kept match let go: left');
  }

  /** The other phone kept no match, or another one: the lobby, as after any reconnect. */
  abandonResume() {
    this.resumeWait = null;
    this.match = null;
    log('kept match let go: the other phone doesn\'t have it');
    this.screens.toast(`${this.theirName || 'Your friend'}'s phone no longer has the match`, 'warn');
    this.fx.clear();
    audio.playMusic('menu');
    this.openLobby();
  }

  /**
   * How long the other phone may go unheard, where the players are now. A
   * friend who went away mid-match is waited for by the pause, which calls
   * the match off itself — the heartbeat only steps in a little after it.
   */
  linkPatience() {
    if (this.mode !== 'match') return LOBBY_SILENCE;
    if (this.theirHiddenAt != null && this.canPause()) return AWAY_LIMIT + 5000;
    return MATCH_SILENCE;
  }

  /* ------------------------------------------------------------------ */
  /* Connection                                                          */

  attachPeer(peer) {
    this.peer = peer;
    this.theirHiddenAt = null;
    this.theirLastAway = null;
    this.missedEmote = null;
    this.laggy = false;
    peer.patience = () => this.linkPatience();
    this.keepAwake(true);
    audio.setDucked(peer.online);
    log(`${peer.isHost ? 'hosting' : 'joining'}${peer.online ? ' online' : ''}: code ready`);
    peer.on('rtt', () => this.onRtt());
    peer.on('stall', () => {
      log('link: stalled, waiting for it to come back');
      // A friend who left the screen takes their end of the link with them
      // (iOS parks the whole page): expected, not a hiccup. So does this
      // phone, when it is the one just back.
      const back = this.lastAway && performance.now() - this.lastAway.back < 5000;
      this.stallShown = this.theirHiddenAt == null && this.hiddenAt == null && !back;
      if (this.stallShown) this.screens.toast('Connection hiccup — hold on…', 'warn');
    });
    peer.on('recover', (ms) => {
      log(`link: back after ${secs(ms)}`);
      if (this.stallShown) this.screens.toast('Connection back', 'good');
      this.stallShown = false;
    });
    peer.on('open', () => {
      this.stopScanner();
      clearInviteLink();
      audio.blip(880, 0.1);
      this.screens.toast(this.rejoin ? 'Reconnected' : 'Connected', 'good');
      this.hs = null;
      this.rejoin = null;
      this.theirProtocol = null;
      this.histIn = null;
      const history = lb.allMatches();
      const older = history.slice(0, Math.max(0, history.length - HISTORY_SHARED));
      peer.send({
        t: 'hello',
        v: PROTOCOL,
        name: this.profile.name || (peer.isHost ? 'HOST' : 'GUEST'),
        char: this.myChar,
        flair: this.profile.flair,
        // The CHROME paddle; builds from before it ignore it and draw the hero's own.
        chrome: this.profile.chrome || undefined,
        matches: history.slice(-HISTORY_SHARED),
        more: older.length,
        // The cloud league this phone syncs with, for a friend's to join.
        league: cloud.leagueKey() || undefined,
        // This phone in a line, so the friend's diagnostics can say what was
        // on the other end. Builds from before it ignore it.
        dev: device(),
        // The match a drop interrupted, to pick up if the friend kept it too.
        keep: this.kept?.mid,
      });
      if (peer.isHost) peer.send(this.setupMsg());
      // The rest of the history, matches between other friends included, so
      // a group that mixes partners converges on one league. A build from
      // before this ignores 'hist' and makes do with the hello's share.
      const chunks = [];
      for (let i = 0; i < older.length; i += HISTORY_CHUNK) {
        const m = older.slice(i, i + HISTORY_CHUNK);
        chunks.push({ t: 'hist', m, end: i + HISTORY_CHUNK >= older.length });
      }
      peer.sendPaced(chunks);
      // Opened behind a chat app, while the reply was still being shared.
      if (document.hidden) peer.send({ t: 'away', v: true });
      if (this.kept) this.restoreMatch();
      else this.openLobby();
    });
    peer.on('msg', (msg) => this.onMessage(msg));
    peer.on('state', (msg) => this.onState(msg));
    peer.on('drop', (reason) => this.onDrop(reason));
  }

  openLobby() {
    this.myReady = false;
    this.theirReady = false;
    this.go('lobby', this.lobbyData());
  }

  /**
   * The newest protocol both phones speak. A phone still running an older
   * cached build (loaded on a WiFi with no internet) can't draw what newer
   * crates put on the court, so the match sticks to what both can show.
   */
  sharedProtocol() {
    // No phone on the other end (a console match, or the one after a drop):
    // whatever the last friend was running no longer matters.
    if (!this.peer) return PROTOCOL;
    // Connected but not yet told: assume the oldest build until 'hello' says
    // otherwise. Their ready follows their hello on the ordered channel, so a
    // match never actually starts on this guess — it is only the safe side.
    return Math.min(PROTOCOL, this.theirProtocol ?? 1);
  }

  /** The stage's crate pool, minus anything the other phone's build predates. */
  stageCrates(stage) {
    const shared = this.sharedProtocol();
    return stage.items.filter((id) => (itemById(id).since || 1) <= shared);
  }

  /**
   * The crates this match will actually deal, as far as this phone can tell —
   * only the host rolls them. A host that sent no protocol predates this
   * filtering and deals whatever its own build does, so a guest can't know
   * (null).
   */
  knownCrates() {
    if (this.peer && !this.peer.isHost && this.theirProtocol === 1) return null;
    return this.stageCrates(this.stage);
  }

  setupMsg() {
    return {
      t: 'setup', stage: this.stage.id, target: this.target, party: this.party,
      night: this.stage.variant === 'night' || undefined,
    };
  }

  /**
   * Whether the host may show a night stage: its player has the level, and
   * the other phone speaks NIGHT_SINCE, so both draw the same stage.
   */
  canNight() {
    return lb.unlockedAt(lb.levelProgress(this.profile.name || 'YOU').level, 'night')
      && this.sharedProtocol() >= NIGHT_SINCE;
  }

  /** The host shows stage `id`, by night when it wants that and may. */
  setStage(id) {
    this.stage = stageView(id, this.night && this.canNight());
  }

  pickMsg() {
    return { t: 'pick', char: this.myChar, flair: this.profile.flair, chrome: !!this.profile.chrome };
  }

  /** CHROME looks by player index (0 host, 1 guest), for the renderer. */
  chromes() {
    const mine = !!this.profile.chrome;
    return this.view === 0 ? [mine, this.theirChrome] : [this.theirChrome, mine];
  }

  lobbyData() {
    return {
      isHost: !this.peer || this.peer.isHost,
      myChar: this.myChar,
      theirChar: this.theirChar,
      theirName: this.theirName,
      theirReady: this.theirReady,
      theirAway: this.theirHiddenAt != null,
      myReady: this.myReady,
      myFlair: this.profile.flair,
      flairProgress: lb.flairProgress(this.profile),
      night: this.stage.variant === 'night',
      nightOK: this.canNight(),
      chrome: !!this.profile.chrome,
      stage: this.stage.id,
      crates: this.knownCrates(),
      target: this.target,
      party: this.party,
      rtt: this.peer?.rtt || 0,
      laggy: this.laggy,
      online: this.online,
      protocol: PROTOCOL,
      theirProtocol: this.theirProtocol,
    };
  }

  refreshLobby() {
    if (this.screens.current === 'lobby') this.screens.update(this.lobbyData());
  }

  /**
   * A heartbeat came back. The lobby's latency figure follows it in place,
   * and its laggy-connection note comes and goes with the smoothed figure.
   */
  onRtt() {
    const avg = this.peer?.rttAvg || 0;
    const laggy = avg > (this.laggy ? LAGGY_CLEAR_MS : LAGGY_MS);
    if (laggy !== this.laggy) {
      this.laggy = laggy;
      log(`link: ${laggy ? 'laggy' : 'no longer laggy'} at ${Math.round(avg)} ms`);
      this.refreshLobby();
    } else if (this.screens.current === 'lobby') {
      this.screens.tickLobby(this.peer.rtt);
    }
  }

  /** Merge the history that streamed in: all of it, or after a drop whatever made it across. */
  finishHistory() {
    const h = this.histIn;
    if (!h) return;
    this.histIn = null;
    this.reportMerge(h.added + lb.mergeMatches(h.recs), h.received + h.recs.length);
  }

  reportMerge(added, received) {
    log(`history: ${received} received, ${added} new`);
    if (!added) return;
    this.screens.toast(`Merged ${added} match${added === 1 ? '' : 'es'}`, 'good');
    // New matches can unlock flair, and change every table on the board.
    if (this.screens.current === 'board') this.screens.refresh();
    else this.refreshLobby();
  }

  onMessage(msg) {
    switch (msg.t) {
      case 'hello': {
        this.theirName = String(msg.name || '').slice(0, 10).toUpperCase();
        this.theirChar = charById(msg.char).id;
        this.theirFlair = lb.flairById(msg.flair).id;
        this.theirChrome = !!msg.chrome;
        this.theirProtocol = Number.isInteger(msg.v) && msg.v > 0 ? msg.v : 1;
        this.theirDevice = typeof msg.dev === 'string' ? msg.dev.replace(/\s+/g, ' ').slice(0, 100) : null;
        log(`friend: ${this.theirDevice || 'a build too old to say'} · protocol ${this.theirProtocol}`);
        const added = lb.mergeMatches(msg.matches);
        const received = Array.isArray(msg.matches) ? msg.matches.length : 0;
        // More to come: gather it all and merge once, so thousands of matches
        // cost one storage write and one toast rather than dozens.
        const more = Math.min(Math.floor(Number(msg.more)) || 0, 10000);
        if (more > 0) this.histIn = { added, received, recs: [], expect: more };
        else this.reportMerge(added, received);
        if (msg.league != null) this.cloudSeen(msg.league, `${this.theirName || 'your friend'}'s cloud league`);
        // A build from before the protocol can't notice a mismatch at all, so
        // whichever phone can names the one that needs updating — itself
        // included.
        if (this.theirProtocol < PROTOCOL) {
          this.screens.toast(`${this.theirName || 'Your friend'}'s game is out of date`, 'warn');
        } else if (this.theirProtocol > PROTOCOL) {
          this.screens.toast('This phone\'s game is out of date', 'warn');
        }
        // Now that the host knows what the guest speaks, a night it wanted
        // can show (or must not).
        if (this.peer.isHost) {
          const was = this.stage;
          this.setStage(this.stage.id);
          if (this.stage !== was) this.peer.send(this.setupMsg());
        }
        if (this.resumeWait) this.settleResume(msg.keep);
        this.refreshLobby();
        break;
      }
      case 'hist':
        if (!this.histIn || !Array.isArray(msg.m)) break;
        // Never hold more than was announced, whatever the other end sends.
        this.histIn.recs.push(...msg.m.slice(0, this.histIn.expect - this.histIn.recs.length));
        if (msg.end) this.finishHistory();
        break;
      case 'setup':
        if (!this.peer.isHost) {
          this.stage = stageView(msg.stage, !!msg.night);
          this.target = msg.target;
          this.party = !!msg.party;
          this.refreshLobby();
        }
        break;
      case 'pick':
        this.theirChar = charById(msg.char).id;
        if (msg.flair != null) this.theirFlair = lb.flairById(msg.flair).id;
        if (msg.chrome != null) this.theirChrome = !!msg.chrome;
        this.refreshLobby();
        break;
      case 'ready':
        this.theirReady = !!msg.v;
        this.refreshLobby();
        break;
      case 'start':
        if (!this.peer.isHost) this.startMatch(msg);
        break;
      case 'resume':
        // The host holds the match this guest kept: on with it.
        if (!this.peer.isHost && this.resumeWait && msg.mid === this.resumeWait.mid) this.confirmResume();
        break;
      case 'sp':
        if (this.peer.isHost && this.match) this.match.setInput(1, { x: this.guestInput.x, special: true });
        break;
      case 'result':
        this.pendingResult = msg.rec;
        break;
      case 'rematch':
        this.theirRematch = true;
        if (this.screens.current === 'results') {
          this.screens.show('results', {
            rec: this.screens.data.rec, view: this.view,
            wantsRematch: this.myRematch, theirRematch: true,
          });
        }
        if (this.peer.isHost && this.myRematch) this.hostStart();
        break;
      case 'emote':
        this.popEmote(Number.isInteger(msg.i) ? msg.i : -1, true);
        break;
      case 'away': {
        // Their page hid or came back. It holds a match when both builds
        // speak PAUSE_SINCE, and tells the Link Lost screen a paused phone
        // from a lost WiFi. Builds from before it never send it, so nothing
        // else may depend on hearing it.
        const now = performance.now();
        if (msg.v) {
          if (this.theirHiddenAt == null) this.theirHiddenAt = now;
        } else if (this.theirHiddenAt != null) {
          this.theirLastAway = { for: now - this.theirHiddenAt, back: now };
          this.theirHiddenAt = null;
        }
        log(`friend: page ${msg.v ? 'hidden' : 'visible'}`);
        this.updateHold();
        this.refreshLobby();
        break;
      }
      case 'bye':
        // A match called off for a phone that stayed away says which one.
        if (msg.why === 'away') this.onDrop(msg.p === this.view ? 'away-self' : 'away');
        else this.onDrop('bye');
        break;
      default:
        break;
    }
  }

  onState(msg) {
    if (!this.match) return;
    if (msg.k === 'i') {
      this.guestInput.x = msg.x;
    } else if (msg.k === 's' && !this.peer.isHost) {
      // A host off its screen sends nothing, so a snapshot arriving meanwhile
      // left before it did — overtaking its 'away' on the other channel — and
      // would set a held court moving again.
      if (this.theirHiddenAt != null && this.canPause()) return;
      const m = this.match;
      // Half a round trip old by now: the balls are drawn that far ahead.
      if (!m.applySnapshot(msg, this.halfTrip())) return;
      this.lastSnapAt = this.menuTime;
      // Paused with both phones on screen: the host has yet to hear that this
      // one is back. Keep counting in rather than flicker back to a pause.
      if (m.paused && this.hiddenAt == null && !this.resumeWait && this.canPause()) m.hold(false);
    }
  }

  /**
   * reason: 'bye'; 'away' or 'away-self' for a match called off because the
   * other phone or this one stayed away too long; 'timeout' for a handshake
   * that never connected; or the peer's 'timeout' | 'disconnected' |
   * 'failed' | 'closed'.
   *
   * A handshake that never connected ends on Couldn't connect, with a Try
   * again. A link that was up and went down unasked goes straight back into
   * the handshake (beginRejoin); one the friend ended, or a match called off,
   * lands on Link Lost with a Reconnect button.
   */
  onDrop(reason) {
    const drop = this.describeDrop(reason);
    this.lastDrop = drop;
    log(`drop: ${reason} · ${drop.facts.map(([k, v]) => `${k.toLowerCase()}: ${v}`).join(' · ')}`);
    this.finishHistory();
    this.stopScanner();
    audio.stopMusic();
    audio.playMusic('menu');
    this.keepAwake(false);
    if (drop.kept) this.keepMatch();
    this.match = null;
    this.resumeWait = null;
    this.hs = null;
    this.handshakeSeq++;
    if (this.peer) { this.peer.close(); this.peer = null; }
    audio.setDucked(false);
    if (drop.auto) this.beginRejoin();
    else this.go('lost', drop);
  }

  /**
   * What the Link Lost screen and the diagnostics say about a drop, taken
   * before the connection is torn down: why, at which step, how long the line
   * had been quiet, and whether either phone had left the screen — which is
   * what tells a WiFi problem from a phone that was paused. `next` is the way
   * on the screen offers: 'retry' a handshake that never connected, or
   * 'rejoin' a friend who was connected; `auto` takes that way at once.
   */
  describeDrop(reason) {
    const now = performance.now();
    const p = this.peer;
    const opened = !!p?.openedAt;
    const step = !opened ? 'handshake' : this.mode === 'match' ? 'match' : this.screens.current;
    const quiet = opened ? now - p.lastSeen : 0;
    const limit = AWAY_LIMIT / 1000;
    const calledOff = reason === 'away' || reason === 'away-self';
    // Kept to pick up once linked again: the score, this phone's first.
    const kept = this.canKeep(reason)
      ? [this.match.scores[this.view], this.match.scores[1 - this.view]] : null;
    const stopped = kept ? 'the match stopped' : 'the match was called off';

    // What happened, naming the friend — or, for the diagnostics report that
    // gets pasted into public issues, not.
    const say = (name) => {
      if (!opened) {
        // The friend's name only arrives once connected, so no names here.
        const host = p ? p.isHost : this.role === 'host';
        // On a network that lets the phones reach each other, the host's
        // phone answers the guest's checks before it has scanned the reply
        // at all; nothing back means nothing got through.
        return this.online
          ? (host ? 'Couldn\'t connect over the internet.'
            : 'Couldn\'t connect over the internet — or the host never got your reply.')
          : (host ? 'The two phones couldn\'t reach each other.'
            : p?.reach() === 'none'
              ? 'Nothing came back from the host\'s phone: the two phones couldn\'t reach each other.'
              : 'The connection never came up. Did the host scan your reply?');
      }
      const who = name || 'your friend';
      const Who = name || 'Your friend';
      return {
        bye: `${Who} left.`,
        away: `${Who} left the game for over ${limit} seconds, so ${stopped}.`,
        'away-self': `You left the game for over ${limit} seconds, so ${stopped}.`,
        timeout: `Nothing came through from ${who}'s phone for ${Math.round(quiet / 1000)} seconds.`,
        disconnected: `The link to ${who}'s phone went down and didn't come back.`,
        failed: `The link to ${who}'s phone failed.`,
        closed: `${Who}'s phone closed the connection.`,
      }[reason] || 'The connection dropped.';
    };
    const text = say(this.theirName);

    const facts = [['When', STEP_LABEL[step] || 'In the menus']];
    if (opened) {
      facts.push(
        ['Last heard', `${secs(quiet)} before`],
        ['This phone', awayText(this.hiddenAt != null ? this.awaySoFar(now) : null, this.lastAway, now, false)],
        ['Their phone', awayText(this.theirHiddenAt != null ? now - this.theirHiddenAt : null, this.theirLastAway, now, true)],
      );
    } else if (p) {
      facts.push(['Trying for', secs(now - p.createdAt)]);
      const reach = p.reach();
      if (reach) facts.push(['Got through', REACH_TEXT[reach]]);
    }
    facts.push(['Playing', this.online ? 'Online' : 'On the same WiFi']);
    if (kept) facts.push(['Match', `kept at ${kept.join('–')} (yours first)`]);

    const leftScreen = this.hiddenAt != null || this.theirHiddenAt != null
      || (this.lastAway && now - this.lastAway.back < 30000)
      || (this.theirLastAway && now - this.theirLastAway.back < 30000);
    const netHint = this.online ? (opened ? ONLINE_HINT : ONLINE_CONNECT_HINT)
      : opened ? WIFI_HINT : this.wifiConnectHint(p);
    const hint = reason === 'bye' ? null : calledOff ? (kept ? KEPT_HINT : CALLED_OFF_HINT)
      : opened && leftScreen ? AWAY_HINT : netHint;

    return {
      reason, step, text, plain: say(null), facts, hint, wall: Date.now(), kept,
      title: calledOff ? (kept ? 'MATCH ON HOLD' : 'CALLED OFF') : opened ? 'LINK LOST' : 'COULDN\'T CONNECT',
      next: opened ? 'rejoin' : 'retry',
      auto: opened && reason !== 'bye' && !calledOff,
      link: p ? this.linkSummary(p, now) : 'none',
    };
  }

  /**
   * What to try after a same-WiFi handshake that never connected, from what
   * it saw: this phone not on the WiFi, or on it but sending over mobile data
   * (Android only — an iPhone keeps traffic for the WiFi on the WiFi); the
   * two phones on different networks; a browser that has the game turned
   * down for the local network; an iPhone browser that iOS keeps off the
   * local network, whose own checks never leave; Chrome, Edge or Brave on
   * Android 17, kept off it the same way; or nothing getting through at all.
   * The general advice when it can't tell.
   */
  wifiConnectHint(p) {
    if (!p) return WIFI_CONNECT_HINT;
    const trouble = p.wifiTrouble();
    if (trouble === 'no-wifi') return NOT_ON_WIFI_HINT;
    if (trouble === 'mobile-data' && isAndroid()) return MOBILE_DATA_HINT;
    const reach = p.reach();
    // Ahead of the networks' own verdict: with the WiFi addresses dropped,
    // whatever the two phones had in common never got tried.
    if (localNetworkPermission() === 'denied' && reach !== 'both') return SITE_BLOCKED_HINT;
    if (p.sameNetwork() === false) return OTHER_NETWORK_HINT;
    const gate = localNetworkGate();
    if (gate && (reach === 'none' || reach === 'theirs')) return localNetworkHint(gate);
    const nearby = nearbyDevicesGate();
    if (nearby && reach === 'none') return nearbyDevicesHint(nearby);
    if (reach === 'none') return NOTHING_THROUGH_HINT;
    return WIFI_CONNECT_HINT;
  }

  /**
   * Straight back into the handshake after a drop, on the same side — the
   * host making a fresh invite, the guest ready to take it — with the stage,
   * the rules and both picks as they were, so picking up where they left off
   * takes one scan on each phone rather than the trip through the menus. The
   * screens say what happened, and Leave gives up.
   */
  beginRejoin() {
    this.rejoin = { name: this.theirName, drop: this.lastDrop };
    log(`reconnecting as ${this.role}`);
    this.retryHandshake();
  }

  /** Start this phone's side of the handshake over. */
  retryHandshake() {
    if (this.role === 'host') this.beginHost();
    else this.openJoin();
  }

  /** Couldn't connect, for an online invite that found no internet address to put in it. */
  noInternet() {
    const drop = {
      reason: 'no-internet', step: 'handshake', wall: Date.now(), next: 'retry', link: 'none',
      title: 'NO INTERNET',
      text: 'This phone couldn\'t find its address on the internet, so there was nothing to put in an invite.',
      facts: [['When', 'Making an online invite']],
      hint: 'Check this phone is online — a WiFi with no internet behind it won\'t do — and try again. '
        + 'On the same WiFi as your friend? Pick Same WiFi instead: it needs no internet at all.',
    };
    this.lastDrop = drop;
    return drop;
  }

  /** The connection in one line, for diagnostics. */
  linkSummary(p, now = performance.now()) {
    const age = p.openedAt ? `open ${secs(now - p.openedAt)}` : `connecting ${secs(now - p.createdAt)}`;
    const same = p.sameNetwork();
    return [
      `${p.isHost ? 'host' : 'guest'}${p.online ? ' online' : ''}`,
      `${p.pc.connectionState} (ice ${p.pc.iceConnectionState})`,
      age,
      p.openedAt ? `last heard ${secs(now - p.lastSeen)} ago` : null,
      p.rtt ? `rtt ${p.rtt} ms (avg ${Math.round(p.rttAvg)})` : null,
      p.openedAt ? `their protocol ${this.theirProtocol ?? '?'}` : null,
      p.candidates(),
      same == null ? null : same ? 'same network' : 'different networks',
      p.openedAt ? null : p.checksText(),
    ].filter(Boolean).join(' · ');
  }

  /** The Copy diagnostics report: this phone, the link, the last drop and the event log. */
  diagnostics() {
    const r = this.renderer;
    const s = r.safe;
    const onOff = (v) => (v ? 'on' : 'off');
    const graphics = this.quality === 'low' ? 'fast' : 'full';
    const why = this.qualityPinned ? 'picked' : this.quality !== this.profile.quality ? 'switched automatically' : null;
    const d = this.lastDrop;
    const zoom = window.visualViewport?.scale || 1;
    const session = navigator.audioSession?.type;
    const gate = localNetworkGate();
    const nearby = nearbyDevicesGate();
    const site = localNetworkPermission();
    const lines = [
      `RoGuPong diagnostics · ${day()} ${clock()}`,
      `build: protocol ${PROTOCOL}`,
      `device: ${device()}`,
      `browser: ${navigator.userAgent}`,
      // Whether it is allowed is out of a page's reach; that it has to be isn't.
      ...(gate ? [`local network: ${gate} has to be allowed onto it (iOS Settings → Privacy & Security → `
        + 'Local Network), or no same-WiFi link comes up; a page can\'t see whether it is'] : []),
      ...(nearby ? [`local network: ${nearby} has to be allowed onto it (Android Settings → Apps → `
        + 'Permissions → Nearby devices), or no same-WiFi link comes up; a page can\'t see whether it is'] : []),
      // Chrome's own permission for this site, which a page can see.
      ...(site ? [`local network, this site in the browser: ${site === 'prompt' ? 'not asked yet' : site}`] : []),
      `screen: ${r.W}x${r.H} at ${window.devicePixelRatio || 1}x, canvas ${r.dpr}x · `
        + `safe area ${s.top}/${s.right}/${s.bottom}/${s.left} (top/right/bottom/left)`,
      `graphics: ${graphics}${why ? ` (${why})` : ''} · ${this.fps ? this.fps + ' fps' : 'fps not measured yet'}`,
      `audio: ${audio.ctx ? audio.ctx.state : 'not started'}${session ? ` (${session} session)` : ''} · `
        + `music ${onOff(this.profile.music)} · sfx ${onOff(this.profile.sfx)}`,
      `wake lock: ${this.wakeLockNote}`,
      `storage: ${this.storageNote} · ${lb.allMatches().length} matches kept`,
      `cloud: ${cloud.describeCloud()}`,
      `page: ${document.hidden ? 'hidden' : 'visible'} · ${navigator.onLine ? 'online' : 'offline'} · `
        + `on ${this.mode === 'match' ? (this.resumeWait ? 'a kept match, checking the friend has it'
          : this.match?.holding ? 'a paused match' : 'a match') : this.screens.current || '?'}`
        + `${this.kept ? ` · a match kept at ${this.kept.match.scores.join('-')}` : ''}`
        + `${zoom > 1.01 ? ` · zoomed in to ${zoom.toFixed(1)}x` : ''}`,
      `link: ${this.peer ? this.linkSummary(this.peer) : 'none'}`,
      `friend: ${this.theirProtocol == null ? 'none yet' : this.theirDevice || 'a build too old to say'}`,
      d ? `last drop: ${d.reason} at ${clock(d.wall)} — ${d.plain || d.text}` : 'last drop: none this session',
      ...(d ? [`  ${d.facts.map(([k, v]) => `${k}: ${v}`).join(' · ')}`, `  link then: ${d.link}`] : []),
      '',
      'events:',
      ...logLines(),
    ];
    return lines.join('\n');
  }

  async copyDiagnostics() {
    const text = this.diagnostics();
    try {
      await navigator.clipboard.writeText(text);
      this.screens.toast('Diagnostics copied — paste them into your report', 'good');
    } catch {
      this.screens.revealText(text);
      this.screens.toast('Selected — long-press to copy');
    }
  }

  /**
   * Pop emote i, sent by the other phone or by this one. A quick-chat line
   * comes in a speech bubble saying who it is from; an index this build
   * doesn't know — a newer phone's — pops as a wave. One that arrives while
   * this page is hidden would play to nobody, so the latest waits for the
   * page to come back.
   */
  popEmote(i, theirs) {
    if (document.hidden) {
      if (theirs) this.missedEmote = { i, theirs };
      return;
    }
    const el = document.getElementById('emote-pop');
    const say = i >= QUICK_CHAT_FROM && i < EMOTES.length;
    el.classList.remove('show');
    el.classList.toggle('say', say);
    if (say) {
      const who = document.createElement('small');
      who.textContent = theirs ? this.theirName || 'FRIEND' : 'YOU';
      el.replaceChildren(who, EMOTES[i]);
    } else {
      el.replaceChildren(emoteCanvas(EMOTES[i] || 'wave', 6));
    }
    void el.offsetWidth;
    el.classList.add('show');
    audio.blip(1000, 0.08, 'square', 0.1);
  }

  /* ------------------------------------------------------------------ */
  /* Signalling                                                          */

  /** What every handshake screen is told besides its stage. */
  signalData(data) {
    return { ...data, online: this.online, rejoin: this.rejoin, slow: !!this.hs?.slow };
  }

  async beginHost() {
    const ticket = ++this.handshakeSeq;
    this.role = 'host';
    this.hs = null;
    this.go('host', this.signalData({ stage: 'making' }));
    this.screens.toast(this.online ? 'Preparing online invite…' : 'Preparing invite…');
    try {
      const peer = await Peer.host({ online: this.online });
      // Cancelled while the invite was being made.
      if (ticket !== this.handshakeSeq) { peer.close(); return; }
      this.attachPeer(peer);
      this.hs = { stage: 'invite', at: performance.now() };
      this.showHostCode();
    } catch (err) {
      if (ticket !== this.handshakeSeq) return;
      if (err.code === 'no-internet') {
        this.go('lost', this.noInternet());
        return;
      }
      this.screens.toast('Could not start: ' + err.message, 'bad');
      this.go('connect', { online: this.online });
    }
  }

  /**
   * The invite screen doubles as the reply scanner: the camera runs while the
   * code is showing, so once the guest holds up their reply the host only has
   * to point the phone at it — no extra tap in between. Online there is no
   * one to point it at; the reply comes back through a chat app, and the
   * invite screen has the box to paste it into.
   */
  showHostCode() {
    this.go('host', this.signalData({ stage: 'code', code: this.peer?.code }));
    if (!this.online && scannerSupported()) {
      requestAnimationFrame(() => this.startScanner((code) => this.acceptAnswer(code, 'by the in-game scanner')));
    }
  }

  /** The guest's first step: the camera on the host's invite, or a box to paste it into. */
  openJoin() {
    this.role = 'guest';
    this.hs = null;
    if (!this.online && scannerSupported()) {
      this.go('join', this.signalData({ stage: 'scan' }));
      requestAnimationFrame(() => this.startScanner((code) => this.beginJoin(code, 'by the in-game scanner')));
    } else {
      this.go('join', this.signalData({ stage: 'paste' }));
    }
  }

  /** `how` the invite got here, in words for the log: which ways iPhones actually manage matters. */
  async beginJoin(offerCode, how) {
    const ticket = ++this.handshakeSeq;
    this.role = 'guest';
    this.hs = null;
    log(`invite taken ${how}`);
    this.go('join', this.signalData({ stage: 'making' }));
    try {
      const peer = await Peer.join(offerCode);
      if (ticket !== this.handshakeSeq) { peer.close(); return; }
      // The invite says where the players are: one made for online play makes
      // this an online game, whichever way this phone came to it.
      this.online = peer.online;
      this.attachPeer(peer);
      this.hs = { stage: 'reply', at: performance.now() };
      if (peer.inviteAt != null) log(`invite made ${madeAgo(Date.now() - peer.inviteAt)}`);
      this.go('join', this.signalData({ stage: 'reply', code: peer.code, inviteAt: peer.inviteAt }));
    } catch (err) {
      if (ticket !== this.handshakeSeq) return;
      log(`invite refused: ${err.message}`);
      this.screens.toast('Bad code: ' + err.message, 'bad');
      this.openJoin();
    }
  }

  /** `how` the reply got here, in words for the log, as for beginJoin. */
  async acceptAnswer(code, how) {
    const peer = this.peer;
    if (!peer || peer.connected) return;
    // Easily done online: copy the invite link to send, then paste it back.
    if (extractCode(code) === peer.code) {
      log(`reply taken ${how} was this phone's own invite`);
      this.screens.toast('That\'s your own invite — paste your friend\'s reply', 'bad');
      return;
    }
    log(`reply taken ${how}`);
    try {
      await peer.acceptAnswer(code);
      if (peer !== this.peer || peer.connected) return;
      this.stopScanner();
      this.hs = { stage: 'connecting', at: performance.now() };
      this.go('host', this.signalData({ stage: 'waiting' }));
    } catch (err) {
      if (peer !== this.peer) return;
      log(`reply refused: ${err.message}`);
      this.screens.toast('Reply rejected: ' + err.message, 'bad');
      this.showHostCode();
    }
  }

  /**
   * Each menu frame of a handshake: keep its status line current, say what
   * to try once it has taken a while, and give up on connecting past the
   * limit rather than pulse forever. An online invite that has sat unanswered
   * a long time is flagged, since it may no longer reach this phone.
   */
  watchHandshake() {
    const hs = this.hs;
    const p = this.peer;
    if (!hs || !p || p.connected || p.closed) return;
    const ms = performance.now() - hs.at;
    const mode = this.online ? 'online' : 'wifi';
    let slowAfter = Infinity;
    let status = null;
    if (hs.stage === 'connecting') {
      const t = CONNECT_TIMES[mode];
      if (ms > t.limit) {
        this.onDrop('timeout');
        return;
      }
      slowAfter = t.slow;
      const ice = p.pc.iceConnectionState;
      status = `${ice === 'connected' || ice === 'completed' ? 'Securing the link' : 'Connecting'} · ${waited(ms)}`;
    } else if (hs.stage === 'reply') {
      slowAfter = REPLY_SLOW[mode];
      status = `${this.online ? 'Waiting for them to paste it' : 'Waiting for the host'} · ${waited(ms)}`;
    } else if (hs.stage === 'invite' && this.online) {
      slowAfter = STALE_INVITE;
      status = `Waiting for their reply · invite made ${madeAgo(ms)}`;
    }
    if (!hs.slow && ms > slowAfter) {
      hs.slow = true;
      log(`handshake: slow at the ${hs.stage} step · ${p.checksText()}`);
      this.screens.showLater();
    }
    if (status) this.screens.tickStatus(status);
  }

  /**
   * The online host is back from the chat app it sent the invite through, and
   * the friend's reply may be on the clipboard. Where the browser lets a page
   * read it unasked — once the player has allowed it — it is taken at once;
   * everywhere else the Paste button is lit up, one tap away.
   */
  async offerPaste() {
    const d = this.screens.data;
    if (!this.online || this.screens.current !== 'host' || d?.stage !== 'code') return;
    this.screens.nudgePaste();
    let granted = false;
    try {
      granted = (await navigator.permissions.query({ name: 'clipboard-read' })).state === 'granted';
    } catch { /* this browser can't say; only a tap reads the clipboard */ }
    if (!granted) return;
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      return;
    }
    // Whatever else is on the clipboard — this phone's own invite, a link,
    // last week's code — is none of the game's business.
    const code = extractCode(text);
    if (!CODE_RE.test(code) || code === this.peer?.code) return;
    try {
      if ((await unpackSignal(code)).role !== 'answer') return;
    } catch {
      return;
    }
    this.acceptAnswer(code, 'from the clipboard unasked');
  }

  startScanner(onCode) {
    this.stopScanner();
    const video = document.getElementById('camera');
    if (!video) return;
    this.scanner = new Scanner();
    this.scanner.start(video, (code) => {
      this.stopScanner();
      audio.blip(1200, 0.1);
      if (navigator.vibrate) navigator.vibrate(40);
      onCode(code);
    }, () => { /* a frame failed to decode; the next one will do */ })
      .catch((err) => {
        this.screens.toast('Camera unavailable: ' + err.message, 'bad');
        // Don't leave a dead black preview sitting on the screen.
        document.getElementById('camera')?.remove();
      });
  }

  async shareCode(kind) {
    const code = this.peer?.code;
    if (!code || !navigator.share) return;
    // The invite travels as a link so the friend just taps it and the game
    // joins itself; the reply stays a bare code, because tapping a link
    // would navigate the host away from its own live connection. Online,
    // each says in a line what it is for, since it arrives in a chat.
    const link = kind === 'link' ? inviteLink(code) : null;
    const reply = this.online ? this.replyMessage(code) : code;
    try {
      if (link) {
        await navigator.share(this.online
          ? { title: 'RoGuPong', text: 'Play RoGuPong with me! Tap to join:', url: link }
          : { title: 'RoGuPong', url: link });
      } else {
        await navigator.share({ text: reply });
      }
    } catch (err) {
      // Closing the sheet is no failure. Anything else — a chat app's own
      // browser that won't share — puts the text up to copy by hand; the
      // clipboard is out of reach by now, the tap long spent.
      if (err.name !== 'AbortError') {
        log(`share failed: ${err.name}`);
        this.screens.revealText(link || reply);
        this.screens.toast('Couldn\'t share — long-press to copy it', 'bad');
      }
    }
  }

  /** An online reply as a chat message: a line for the friend, then the code the paste box finds in it. */
  replyMessage(code) {
    return `My RoGuPong reply — paste it into your game:\n${code}`;
  }

  async pasteFromClipboard(next) {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch (err) {
      // On iOS the read waits on a Paste bubble, and passing it up refuses.
      log(`clipboard read failed: ${err.name}`);
      this.screens.toast('Clipboard unavailable — long-press the box and paste', 'bad');
      return;
    }
    if (next === 'use-league') {
      this.importLeague(text);
      return;
    }
    const code = extractCode(text);
    if (!CODE_RE.test(code)) {
      this.screens.toast('No RoGuPong code in the clipboard', 'bad');
      return;
    }
    if (next === 'use-answer') this.acceptAnswer(code, 'from the clipboard');
    else this.beginJoin(code, 'from the clipboard');
  }

  /* ------------------------------------------------------------------ */
  /* History in and out by hand                                          */

  /**
   * Make the league code before anyone taps Share — the board asks for it
   * each time it is drawn. The share sheet only opens inside the tap's user
   * gesture, which some browsers let lapse across the await deflating takes.
   */
  prepareLeague() {
    const rev = lb.historyRevision();
    const key = cloud.leagueKey();
    if (this.league?.rev === rev && this.league.key === key) return;
    const pending = { rev, key, made: null };
    this.league = pending;
    league.leagueCode(lb.allMatches(), key)
      .then((made) => { pending.made = made; })
      .catch((err) => log(`league code failed: ${err.message}`));
  }

  async shareLeague() {
    const fresh = this.league?.rev === lb.historyRevision() && this.league.key === cloud.leagueKey();
    const made = fresh ? this.league.made : null;
    if (!made) {
      this.prepareLeague();
      this.screens.toast('Packing the league — tap again in a moment');
      return;
    }
    if (!made.count) {
      this.screens.toast('No matches to share yet', 'bad');
      return;
    }
    if (made.count < made.total) {
      this.screens.toast(`Only the newest ${made.count} matches fit in one message`, 'warn');
    }
    const text = league.leagueMessage(made);
    if (navigator.share) {
      try {
        await navigator.share({ text });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;      // the share sheet was closed
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      this.screens.toast('League copied — send it to your friends', 'good');
    } catch {
      this.screens.revealText(text);
      this.screens.toast('Selected — long-press to copy');
    }
  }

  async importLeague(text) {
    const code = league.findLeagueCode(text);
    if (!code) {
      this.screens.toast('No league code in there', 'bad');
      return;
    }
    let got;
    try {
      got = await league.readLeague(code);
    } catch (err) {
      this.screens.toast(`Can't read that league: ${err.message}`, 'bad');
      return;
    }
    const recs = got.records;
    const added = lb.mergeMatches(recs, 'import');
    log(`league import: ${recs.length} in the code, ${added} new`);
    this.screens.toast(added
      ? `Added ${added} match${added === 1 ? '' : 'es'}`
      : `Nothing new — you already had all ${recs.length}`, added ? 'good' : '');
    this.go('board', { tab: 'standings' });
    if (got.key) this.cloudSeen(got.key, 'the league\'s cloud sync');
  }

  /** The history as CSV for a bug report or balance discussion; names hidden unless asked. */
  async copyHistory(names) {
    const n = lb.allMatches().length;
    if (!n) {
      this.screens.toast('No matches yet', 'bad');
      return;
    }
    const text = league.historyCsv({ names });
    try {
      await navigator.clipboard.writeText(text);
      this.screens.toast(`${n} match${n === 1 ? '' : 'es'} copied${names ? '' : ' — names hidden'}`, 'good');
    } catch {
      this.screens.revealText(text);
      this.screens.toast('Selected — long-press to copy');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Cloud league sync (optional)                                        */

  /**
   * Sync with the cloud league in a moment — never mid-match, where it waits
   * for the menus. Every reason to sync comes through here: the page opening
   * or coming back, a match landing on this phone, the leaderboard opening,
   * the network returning. A burst of them makes one sync.
   */
  requestSync(delay = 1500) {
    if (!cloud.leagueKey() || !cloud.cloudReady()) return;
    clearTimeout(this.cloudTimer);
    this.cloudTimer = setTimeout(() => this.runSync(), delay);
  }

  /** requestSync, if the last good sync is older than `age`. */
  syncIfStale(age, delay) {
    const s = cloud.cloudStatus();
    if (s.key && Date.now() - s.at > age) this.requestSync(delay);
  }

  async runSync() {
    // Mid-match, or one sync already under way (whose result is its
    // caller's to report): ask again in a while.
    if (this.mode === 'match' || cloud.cloudStatus().syncing) { this.requestSync(5000); return; }
    // The 'online' event asks again.
    if (!navigator.onLine) return;
    this.screens.tickCloud();
    const r = await cloud.syncLeague(() => this.mode === 'match');
    if (r.failure) {
      // Once per losing streak: on a WiFi with no internet every try fails.
      if (!this.cloudBackoff) log(`cloud: sync failed (${r.failure})`);
      this.cloudBackoff = Math.min(this.cloudBackoff * 2 || SYNC_RETRY, SYNC_RETRY_CAP);
      this.requestSync(this.cloudBackoff);
    } else {
      if (this.cloudBackoff) log('cloud: synced again');
      this.cloudBackoff = 0;
    }
    if (r.up || r.added) log(`cloud: ${r.up} sent, ${r.down} fetched, ${r.added} new`);
    // New matches change every table; otherwise only the sync lines move,
    // and redrawing the whole board for them would flash it.
    if (r.added && this.mode !== 'match') {
      this.screens.toast(`${r.added} new match${r.added === 1 ? '' : 'es'} from the cloud league`, 'good');
      this.refreshBoard();
      this.refreshLobby();
    } else {
      this.screens.tickCloud();
    }
  }

  refreshBoard() {
    if (this.screens.current === 'board') this.screens.refresh();
  }

  /**
   * A friend's phone syncs with a cloud league: its hello said so, or a
   * league code it shared did. A phone in no league joins — that is how a
   * group ends up in one without anyone typing a key. A phone in another
   * league, or whose player left cloud sync, is only offered it on the
   * leaderboard. `label` names the league for those words.
   */
  cloudSeen(key, label) {
    if (!cloud.cloudReady() || !cloud.validKey(key) || key === cloud.leagueKey()) return;
    if (cloud.leagueKey() || cloud.cloudStatus().off) {
      this.cloudOffer = { key, label };
      this.screens.tickCloud();
      return;
    }
    cloud.joinLeague(key);
    log('cloud: joined a friend\'s league');
    this.cloudJoined(`Joined ${label}`);
  }

  /** In a league from now on — joined or started: send everything, fetch everything. */
  cloudJoined(note) {
    this.cloudOffer = null;
    this.cloudBackoff = 0;
    this.screens.toast(note, 'good');
    this.requestSync(300);
    this.refreshBoard();
  }

  stopScanner() {
    if (this.scanner) {
      this.scanner.stop();
      this.scanner = null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Actions from the UI                                                 */

  handleAction(action, data) {
    switch (action) {
      case 'play':
        this.tryImmersive();
        audio.playMusic('menu');
        this.go('connect', { online: this.online });
        break;
      case 'connect-mode':
        this.online = data.mode === 'online';
        this.go('connect', { online: this.online });
        break;
      case 'title':
        this.leave(false);
        this.rejoin = null;
        this.forgetKept();
        this.go('title');
        break;
      case 'howto': this.go('howto'); break;
      case 'board':
        this.go('board', { tab: 'standings' });
        this.syncIfStale(SYNC_FRESH, 300);
        break;
      case 'board-tab': this.go('board', { tab: data.tab }); break;
      // Unfolding a hero or widening the balance filter stays on the same
      // board, so it skips go() and its log line.
      case 'board-hero': {
        const d = this.screens.data;
        this.screens.update({ ...d, hero: d.hero === data.hero ? null : data.hero });
        break;
      }
      case 'board-balance': {
        const d = this.screens.data;
        this.screens.update({ ...d, allBalances: !d.allBalances });
        break;
      }
      case 'wipe':
        if (confirm('Erase all match history on this phone? Friends who hold these matches '
          + 'will pass them back the next time you connect.'
          + (cloud.leagueKey() ? ' The cloud league keeps its copy.' : ''))) {
          lb.clearHistory();
          this.screens.refresh();
          this.screens.toast('History cleared');
        }
        break;
      case 'copy-history': this.copyHistory(data.names === 'yes'); break;
      case 'share-league': this.shareLeague(); break;
      case 'import-league': this.go('league'); break;
      case 'use-league': {
        const v = document.getElementById('paste-input')?.value;
        if (v?.trim()) this.importLeague(v);
        break;
      }
      case 'cloud-start':
        cloud.startLeague();
        log('cloud: started a league');
        this.cloudJoined('Cloud league started — friends join by playing you');
        break;
      case 'cloud-join': {
        const offer = this.cloudOffer;
        if (!offer) break;
        cloud.joinLeague(offer.key);
        log('cloud: joined a friend\'s league');
        this.cloudJoined(`Joined ${offer.label}`);
        break;
      }
      case 'cloud-sync':
        clearTimeout(this.cloudTimer);
        this.runSync();
        break;
      case 'cloud-leave':
        if (confirm('Stop syncing this phone with the cloud league? Its matches stay on this phone, '
          + 'and what the league already holds stays there.')) {
          cloud.leaveLeague();
          clearTimeout(this.cloudTimer);
          log('cloud: left the league');
          this.screens.toast('Cloud sync off');
          this.refreshBoard();
        }
        break;
      case 'toggle-music':
        this.profile.music = !this.profile.music;
        audio.setMusic(this.profile.music);
        if (this.profile.music) audio.playMusic('menu');
        lb.saveProfile(this.profile);
        this.screens.refresh();
        break;
      case 'toggle-quality':
        // An explicit choice also stops the frame-rate watcher from second
        // guessing it later in the session.
        this.setQuality(this.quality === 'low' ? 'high' : 'low');
        this.screens.refresh();
        break;
      case 'copy-diag': this.copyDiagnostics(); break;
      case 'toggle-sfx':
        this.profile.sfx = !this.profile.sfx;
        audio.setSfx(this.profile.sfx);
        lb.saveProfile(this.profile);
        this.screens.refresh();
        break;

      case 'host': this.beginHost(); break;
      case 'join': this.openJoin(); break;
      case 'join-paste': this.stopScanner(); this.go('join', this.signalData({ stage: 'paste' })); break;
      case 'use-pasted': {
        const v = document.getElementById('paste-input')?.value.trim();
        if (v) this.beginJoin(v, 'from the paste box');
        break;
      }
      case 'paste-answer': this.stopScanner(); this.go('pasteAnswer', this.signalData({})); break;
      case 'use-answer': {
        const v = document.getElementById('paste-input')?.value.trim();
        if (v) this.acceptAnswer(v, 'from the paste box');
        break;
      }
      case 'host-back':
        this.stopScanner();
        this.showHostCode();
        break;
      case 'copy-code': this.copyCode(); break;
      case 'share-code': this.shareCode(data.share); break;
      case 'clip-paste': this.pasteFromClipboard(data.next); break;
      case 'cancel':
        this.stopScanner();
        this.leave(true);
        this.rejoin = null;
        this.forgetKept();
        this.go('connect', { online: this.online });
        break;
      // Couldn't connect's Try again, or a slow handshake's fresh start: the
      // same side over again, in the same mode.
      case 'retry':
        this.leave(false);
        this.retryHandshake();
        break;
      case 'rejoin': this.beginRejoin(); break;

      case 'pick-char':
        this.myChar = data.char;
        this.saveProfile();
        this.peer?.send(this.pickMsg());
        this.refreshLobby();
        break;
      case 'pick-chrome':
        if (!lb.unlockedAt(lb.levelProgress(this.profile.name || 'YOU').level, 'chrome')) break;
        this.profile.chrome = !this.profile.chrome;
        lb.saveProfile(this.profile);
        this.peer?.send(this.pickMsg());
        this.refreshLobby();
        break;
      case 'toggle-night':
        if (!this.canNight()) break;
        this.night = !this.night;
        this.setStage(this.stage.id);
        this.peer?.send(this.setupMsg());
        this.refreshLobby();
        break;
      case 'pick-flair': {
        if (!lb.flairProgress(this.profile).unlocked[data.flair]) break;
        this.profile.flair = lb.flairById(data.flair).id;
        lb.saveProfile(this.profile);
        this.peer?.send(this.pickMsg());
        this.refreshLobby();
        break;
      }
      case 'cycle-stage': {
        const i = STAGES.findIndex((s) => s.id === this.stage.id);
        this.setStage(STAGES[(i + 1) % STAGES.length].id);
        this.peer?.send(this.setupMsg());
        this.refreshLobby();
        break;
      }
      case 'cycle-target': {
        const options = [5, 7, 11];
        this.target = options[(options.indexOf(this.target) + 1) % options.length];
        this.peer?.send(this.setupMsg());
        this.refreshLobby();
        break;
      }
      case 'cycle-party':
        this.party = !this.party;
        this.peer?.send(this.setupMsg());
        this.refreshLobby();
        break;
      case 'ready':
        this.myReady = !this.myReady;
        this.peer?.send({ t: 'ready', v: this.myReady });
        this.refreshLobby();
        break;
      case 'start': this.hostStart(); break;
      case 'rematch':
        this.myRematch = true;
        this.peer?.send({ t: 'rematch' });
        if (this.peer?.isHost && this.theirRematch) this.hostStart();
        else {
          this.screens.show('results', {
            rec: this.screens.data.rec, view: this.view,
            wantsRematch: true, theirRematch: this.theirRematch,
          });
        }
        break;
      case 'emote': {
        const i = Number(data.emote) || 0;
        this.popEmote(i, false);
        this.peer?.send({ t: 'emote', i });
        break;
      }
      case 'leave':
        this.leave(true);
        this.rejoin = null;
        this.forgetKept();
        this.go('title');
        break;
      default:
        break;
    }
  }

  hostStart() {
    if (!this.peer?.isHost) return;
    const setup = {
      t: 'start',
      seed: (Math.random() * 0xffffffff) >>> 0,
      stage: this.stage.id,
      night: this.stage.variant === 'night' || undefined,
      target: this.target,
      party: this.party,
      chars: [this.myChar, this.theirChar],
      mid: lb.newMatchId(),
      balance: BALANCE,
    };
    this.peer.send(setup);
    this.startMatch(setup);
  }

  leave(notify) {
    this.finishHistory();
    this.stopScanner();
    // Any handshake still being made is abandoned with it.
    this.handshakeSeq++;
    this.hs = null;
    if (this.peer) {
      if (notify) this.peer.send({ t: 'bye' });
      this.peer.close();
      this.peer = null;
    }
    this.match = null;
    this.resumeWait = null;
    this.finishing = false;
    this.keepAwake(false);
    audio.setDucked(false);
    audio.playMusic('menu');
  }

  async copyCode() {
    const code = this.peer?.code;
    if (!code) return;
    // Online, an invite pasted into a chat should arrive as a link to tap.
    const invite = this.online && this.peer.isHost;
    const text = !this.online ? code : invite ? inviteLink(code) : this.replyMessage(code);
    try {
      await navigator.clipboard.writeText(text);
      this.screens.toast(!this.online ? 'Code copied — send it however you like'
        : invite ? 'Invite copied — paste it into your chat' : 'Reply copied — send it back to your friend', 'good');
    } catch {
      // Online the code box sits folded away, and holds the bare code rather
      // than the link or message that should go: show what to send instead.
      this.screens.revealText(text);
      this.screens.toast('Selected — long-press to copy');
    }
  }

  tryImmersive() {
    const el = document.documentElement;
    if (!document.fullscreenElement && el.requestFullscreen) {
      el.requestFullscreen({ navigationUI: 'hide' })
        .then(() => screen.orientation?.lock?.('portrait'))
        .catch(() => { /* the game plays fine in a normal tab */ });
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.rogupong = new App();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline play is a bonus */ });
  }
});
