// RoGuPong — every screen that isn't the match itself.
//
// Plain DOM over the game canvas: menus need to scroll, wrap text and accept
// typed input, all of which the browser does better than a canvas ever will.
// The retro look comes from the stylesheet plus pixel-font headings rendered
// into small canvases.

import { drawText, measure, GLYPH_H } from './pixelfont.js';
import { renderLogoTo } from './logo.js';
import { CHARACTERS, BALANCE, byId as charById } from '../game/characters.js';
import { STAGES, stageView } from '../game/stages.js';
import { itemById } from '../game/items.js';
import { drawFighter } from '../game/render.js';
import { drawQrToCanvas } from '../net/qr.js';
import { prettyCode, inviteLink, extractCode, CODE_RE } from '../net/sdp.js';
import { scannerSupported } from '../net/scanner.js';
import * as lb from '../data/leaderboard.js';
import { findLeagueCode } from '../data/league.js';
import * as cloud from '../data/cloud.js';
import { isIOS, inAppBrowser, localNetworkGate, localNetworkPermission } from '../diag.js';
import { emoteCanvas, EMOTE_LABELS } from './emotes.js';
import { iconCanvas, ICON_FOR_ACTION } from './icons.js';
import { badgeCanvas } from './badges.js';

// Indices ride the wire ({t:'emote', i}), so only ever append — reordering
// would make old phones pop the wrong one. Eight pixel icons (emotes.js) in
// two grid rows, then the quick-chat lines, which a build from before them
// pops as a wave; builds before the icons show the same eight as emoji. The
// last line is a rivalry's own, offered only to a pair at RIVAL_LINE_RANK or
// above.
export const EMOTES = [
  'fire', 'cool', 'scream', 'pizza', 'lol', 'ghost', 'rocket', 'poop',
  'GG', 'Nice shot!', 'So close!', 'Rematch?', 'Ready?', 'One sec!', 'Sorry!', 'Hurry up!',
  'Not you again!',
];
export const QUICK_CHAT_FROM = 8;
const RIVAL_LINE = 16;

/**
 * A panel heading in the pixel font: left-aligned, wrapped on words to
 * `maxWidth`, so a long one on a narrow phone takes two lines rather than
 * running out of its panel. The screen's h3 elements become these (see
 * pixelHeadings), leaving only body text to the phone's monospace.
 */
export function pixelHeading(text, { color = '#5fd9ff', maxWidth = 320, scale = 2 } = {}) {
  const words = String(text).replace(/[\u2018\u2019]/g, "'").toUpperCase().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const next = line ? line + ' ' + w : w;
    if (line && measure(next, scale) + scale * 2 > maxWidth) { lines.push(line); line = w; }
    else line = next;
  }
  if (line) lines.push(line);
  const lineH = GLYPH_H * scale + scale * 2;
  const w = Math.max(1, ...lines.map((l) => measure(l, scale) + scale * 2));
  const h = lineH * lines.length;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(w * dpr);
  canvas.height = Math.ceil(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.className = 'pixel-h';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', text);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;
  lines.forEach((l, i) => drawText(ctx, l, scale, i * lineH + lineH / 2, {
    scale, color, outline: '#1a0d2b', align: 'left', baseline: 'middle',
  }));
  return canvas;
}

/**
 * Every h3 under `root` repainted in the pixel font. A gold one (class
 * warn) or one coloured inline keeps its colour; the rest are cyan, as the
 * h3 style was. The h3's own margins carry over.
 */
export function pixelHeadings(root, maxWidth) {
  for (const h of root.querySelectorAll('h3')) {
    const color = h.classList.contains('warn') ? '#ffd93b' : h.style.color || '#5fd9ff';
    const c = pixelHeading(h.textContent.trim(), { color, maxWidth });
    if (h.style.marginTop) c.style.marginTop = h.style.marginTop;
    h.replaceWith(c);
  }
}

/**
 * A pixel icon in front of each main button's label — Play, Host, Join,
 * Leaderboard, How to play, Back, Rematch — matched by data-action and drawn
 * in the button's own text colour, so a gold button gets a dark glyph and a
 * purple one a light one.
 */
export function buttonIcons(root) {
  for (const btn of root.querySelectorAll('.btn[data-action]')) {
    // A button can name its own icon; the ready button shows a check once pressed.
    const id = btn.dataset.icon || ICON_FOR_ACTION[btn.dataset.action];
    if (!id || btn.querySelector('.btn-icon')) continue;
    const label = document.createElement('span');
    label.append(...btn.childNodes);
    btn.classList.add('iconed');
    btn.append(iconCanvas(id, 2, getComputedStyle(btn).color), label);
  }
}

/** Every `<i data-badge="id">` under `root` becomes that badge's pixel glyph, in line. */
export function fillBadges(root) {
  for (const slot of root.querySelectorAll('i[data-badge]')) slot.replaceWith(badgeCanvas(slot.dataset.badge, 1));
}
const badge = (id) => `<i data-badge="${id}"></i>`;

/** A heading rendered in the game's own pixel font. */
export function pixelLabel(text, opts = {}) {
  const { scale = 3, color = '#ffd93b', outline = '#1a0d2b', tracking = 1 } = opts;
  const canvas = document.createElement('canvas');
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = measure(text, scale, tracking) + scale * 2;
  const h = GLYPH_H * scale + scale * 2;
  canvas.width = Math.ceil(w * dpr);
  canvas.height = Math.ceil(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.className = 'pixel-label';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;
  drawText(ctx, text, w / 2, h / 2, {
    scale, color, outline, tracking, align: 'center', baseline: 'middle',
  });
  return canvas;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** How long ago an invite was made, in words: "just now", "4 min ago", "2 h ago". */
export function madeAgo(ms) {
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return 'just now';
  if (min < 90) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

// An online invite this old may no longer reach the phone that made it — its
// way in from the internet can lapse — so both phones say so.
export const STALE_INVITE = 10 * 60000;

/**
 * Opened inside a chat app's own browser: leaving it for the chat, to send a
 * code, closes the page and the handshake with it. The app's menu hands the
 * page — invite and all — to the phone's own browser.
 */
function inAppNote() {
  if (!inAppBrowser()) return '';
  const browser = isIOS() ? 'Safari' : 'your browser';
  return `<small class="warn" style="display:block;margin-top:8px"><b>This opened inside another
    app.</b> Leaving it to send a code closes the game, so open this page in ${browser} first:
    the app&rsquo;s &middot;&middot;&middot; or share menu &rarr; Open in ${browser}.</small>`;
}

/**
 * An iPhone browser other than Safari asks iOS's leave before it reaches the
 * other phone on the WiFi (diag.js localNetworkGate), with a system prompt
 * that comes up over the game mid-handshake. Said before it does, so it gets
 * an Allow. A chat app's own browser gets the open-in-Safari note instead.
 *
 * Any browser that has the game turned down for the local network (Chrome's
 * own permission, diag.js localNetworkPermission) is told so here too: it
 * would drop the other phone's WiFi addresses and wait for nothing.
 */
function localNetworkNote() {
  if (localNetworkPermission() === 'denied') {
    return `<small class="warn" style="display:block;margin-top:8px"><b>This browser has the game
      blocked from the local network</b>, so it can&rsquo;t reach the other phone on the WiFi.
      Allow it first: the icon at the left of the address bar &rarr; Permissions &rarr; Local
      network access.</small>`;
  }
  const name = localNetworkGate();
  if (!name || name === 'this app') return '';
  const Name = name[0].toUpperCase() + name.slice(1);
  return `<small class="warn" style="display:block;margin-top:8px"><b>${esc(Name)} on iPhone:</b>
    when it asks to find devices on your local network, tap <b>Allow</b> &mdash; without that it
    can&rsquo;t reach the other phone.</small>`;
}

/**
 * A crate's glyph, drawn in the pixel font exactly as it appears on court.
 * Markup leaves a <span data-glyph="id"> where one goes; fillGlyphs swaps
 * the canvases in once the HTML is parsed.
 */
const glyphSlot = (id) => `<span data-glyph="${esc(id)}"></span>`;
function fillGlyphs(root) {
  for (const slot of root.querySelectorAll('[data-glyph]')) {
    const item = itemById(slot.dataset.glyph);
    const c = pixelLabel(item.glyph, { scale: 2, color: item.color, tracking: 0 });
    c.className = 'crate-glyph';
    c.style.display = 'inline-block';
    c.style.verticalAlign = 'middle';
    c.style.margin = '0 5px 0 0';
    slot.replaceWith(c);
  }
}

/** A crate as a compact line: glyph, then its name in its own colour. */
const crateName = (item) =>
  `${glyphSlot(item.id)}<b style="color:${item.color}">${esc(item.name)}</b>`;

export class Screens {
  constructor(root, app) {
    this.root = root;
    this.app = app;
    this.current = null;
    this.logoCanvas = null;
    this.toastHost = document.getElementById('toast');
    root.addEventListener('click', (e) => this.onClick(e));
    // iOS scrolls the whole page to lift a focused box above the keyboard,
    // and doesn't always scroll it back when the keyboard goes: the menus
    // stay shifted, with taps landing off target.
    document.addEventListener('focusout', () => setTimeout(() => {
      const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
      if (!typing && (window.scrollX || window.scrollY)) window.scrollTo(0, 0);
    }, 100));
  }

  get profile() { return this.app.profile; }

  /* ---------------------------------------------------------------- */

  show(name, data = {}) {
    this.current = name;
    this.data = data;
    this.logoCanvas = null;
    this.root.classList.remove('hidden');
    // The pause screen stands over a court still in view, dimmed.
    this.root.classList.toggle('over-match', name === 'paused');
    this.root.scrollTop = 0;
    const build = this['screen' + name[0].toUpperCase() + name.slice(1)];
    if (!build) throw new Error('unknown screen: ' + name);
    // A box pulled out from under the keyboard — a pasted code submitting
    // itself — lets the keyboard go properly only if it lets go first.
    document.activeElement?.blur?.();
    this.root.innerHTML = '';
    this.root.appendChild(build.call(this, data));
    pixelHeadings(this.root, this.headingWidth());
    buttonIcons(this.root);
    fillBadges(this.root);
  }

  /** The widest a panel heading can be: the panel's inside, on this screen. */
  headingWidth() {
    return Math.min(this.root.clientWidth - 62, 426);
  }

  hide() {
    this.current = null;
    this.root.classList.add('hidden');
    this.root.innerHTML = '';
  }

  refresh() {
    if (this.current) this.update(this.data);
  }

  /** Draw the current screen again with new data, where the player had scrolled to. */
  update(data) {
    const y = this.root.scrollTop;
    this.show(this.current, data);
    this.root.scrollTop = y;
  }

  onClick(e) {
    const el = e.target.closest('[data-action]');
    if (!el || el.disabled) return;
    this.app.audio.unlock();
    this.app.audio.menu();
    this.app.handleAction(el.dataset.action, el.dataset, el);
  }

  toast(message, kind = '', badgeId = null) {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = message;
    // A pixel badge in front of the news — a level up, a rivalry, a flair.
    if (badgeId) el.prepend(badgeCanvas(badgeId, 1), ' ');
    this.toastHost.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .3s';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 320);
    }, kind === 'bad' || kind === 'warn' ? 4200 : 2400);
  }

  /**
   * Put a block of text on the current screen, selected, for when the
   * clipboard is out of reach. The box is selectable, so a long-press copies it.
   */
  revealText(text) {
    const screen = this.root.querySelector('.screen');
    if (!screen) return;
    let box = screen.querySelector('#reveal');
    if (!box) {
      box = document.createElement('div');
      box.id = 'reveal';
      box.className = 'code-box report';
      screen.appendChild(box);
    }
    box.textContent = text;
    const range = document.createRange();
    range.selectNodeContents(box);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    box.scrollIntoView({ block: 'nearest' });
  }

  tickLogo(time) {
    if (this.logoCanvas && this.logoCanvas.isConnected) {
      renderLogoTo(this.logoCanvas, Math.min(this.root.clientWidth - 36, 420), time);
    }
  }

  /*
   * In-place updates for screens a redraw would disturb — a half-typed paste,
   * a camera that is running, a scroll position.
   */

  /** A handshake screen's status line. */
  tickStatus(text) {
    const el = document.getElementById('hs-status');
    if (el && el.textContent !== text) el.textContent = text;
  }

  /** A handshake that is taking a while: bring up what to try. */
  showLater() {
    const el = document.getElementById('hs-later');
    if (el) el.hidden = false;
  }

  /** The leaderboard's cloud sync lines, as a sync starts and ends. */
  tickCloud() {
    const el = document.getElementById('cloud-box');
    if (!el) return;
    el.innerHTML = this.cloudHtml();
    pixelHeadings(el, this.headingWidth());
  }

  /** The lobby's latency figure. */
  tickLobby(rtt) {
    const el = document.getElementById('lobby-rtt');
    if (el) el.textContent = rtt ? `${rtt}ms` : 'linked';
  }

  /** Back from sending the invite: point at the Paste button. */
  nudgePaste() {
    const btn = document.getElementById('clip-paste');
    if (btn) {
      btn.classList.remove('nudge');
      void btn.offsetWidth;
      btn.classList.add('nudge');
    }
    this.toast('Got their reply? Paste it here');
  }

  /**
   * The name box, saved as it is typed: uppercase, ten characters at most.
   * Saved with every key, since a handshake box can be taken away — the link
   * opening — before it is ever left.
   */
  nameInput() {
    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'pname';
    input.maxLength = 10;
    input.placeholder = 'YOUR NAME';
    input.value = this.profile.name;
    input.autocomplete = 'off';
    input.spellcheck = false;
    const commit = () => {
      this.profile.name = input.value.trim().toUpperCase().slice(0, 10);
      this.app.saveProfile();
      // The level belongs to the name, so a new name shows its own.
      const level = document.getElementById('plevel');
      if (level) level.innerHTML = this.levelHtml(lb.levelProgress(this.profile.name || 'YOU'));
    };
    input.addEventListener('input', commit);
    input.addEventListener('change', commit);
    input.addEventListener('blur', commit);
    return input;
  }

  /** "LV 12", gold and starred at the top level. */
  lvTag(level) {
    return level >= lb.LEVEL_CAP ? `<span class="lv-top">★&nbsp;LV&nbsp;${level}</span>`
      : `<span class="warn">LV&nbsp;${level}</span>`;
  }

  /** "LV 12 · ACE", the XP into the level and a bar toward the next; `fill` overrides the bar's width. */
  levelHtml(p, { title = '', fill = null } = {}) {
    const pct = p.need ? Math.round((100 * p.into) / p.need) : 100;
    const rank = lb.titleFor(p.level);
    return `
      <div class="title-bar">
        <b class="warn">${title}${this.lvTag(p.level)}${rank ? ` &middot; ${rank}` : ''}</b>
        <small class="muted">${p.need ? `${p.into}/${p.need} XP` : 'top level'}</small>
      </div>
      <div class="xpbar"><i data-to="${pct}" style="width:${fill ?? pct}%"></i></div>`;
  }

  /**
   * Emotes and quick-chat, for talking without free text: the lobby, the
   * results and the pause screen carry them — never a rally in progress.
   */
  emoteBar() {
    const bar = document.createElement('div');
    bar.className = 'chat';
    const icon = (id, i) =>
      `<button data-action="emote" data-emote="${i}" aria-label="${esc(EMOTE_LABELS[id] || id)}"></button>`;
    const btn = (e, i) => `<button data-action="emote" data-emote="${i}">${esc(e)}</button>`;
    const rivals = lb.rivalry(this.profile.name || 'YOU', this.app.theirName || 'FRIEND').rank >= lb.RIVAL_LINE_RANK;
    const lines = EMOTES.map((e, i) => i).filter((i) => i >= QUICK_CHAT_FROM && (i !== RIVAL_LINE || rivals));
    bar.innerHTML = `
      <div class="emotes">${EMOTES.slice(0, QUICK_CHAT_FROM).map(icon).join('')}</div>
      <div class="quick">${lines.map((i) => btn(EMOTES[i], i)).join('')}</div>`;
    bar.querySelectorAll('.emotes button').forEach((b, i) => b.appendChild(emoteCanvas(EMOTES[i], 3)));
    return bar;
  }

  /* ---------------------------------------------------------------- */
  /* Title                                                             */

  screenTitle() {
    const wrap = document.createElement('div');
    wrap.className = 'screen';

    const logo = document.createElement('canvas');
    logo.className = 'pixel-label';
    this.logoCanvas = logo;
    wrap.appendChild(logo);
    renderLogoTo(logo, Math.min(this.root.clientWidth - 36, 420), 0);

    const tag = document.createElement('div');
    tag.className = 'credit';
    tag.innerHTML = 'Two phones &middot; one WiFi &middot; no server';
    wrap.appendChild(tag);

    // Kept short on purpose: with Play on its own line and the rest on a row,
    // a phone shows the stage painting above the logo and below the panels.
    const menu = document.createElement('div');
    menu.className = 'panel';
    menu.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px">
        <button class="btn" data-action="play">Play</button>
        <div class="row">
          <button class="btn small secondary" data-action="board">Leaderboard</button>
          <button class="btn small secondary" data-action="howto">How to play</button>
        </div>
      </div>`;
    wrap.appendChild(menu);

    const who = document.createElement('div');
    who.className = 'panel tight';
    who.innerHTML = `
      <div class="title-bar" style="margin-bottom:8px">
        <h3>Player</h3>
        <small class="muted">tap to change</small>
      </div>
      <div class="row wrap" style="margin-top:10px">
        <button class="btn small secondary" data-action="toggle-music">Music ${this.profile.music ? 'on' : 'off'}</button>
        <button class="btn small secondary" data-action="toggle-sfx">Sfx ${this.profile.sfx ? 'on' : 'off'}</button>
        <button class="btn small secondary" data-action="toggle-quality">${this.app.quality === 'low' ? 'Fast' : 'Full'} gfx</button>
      </div>
      <small class="muted" style="display:block;margin-top:6px">
        Fast graphics drop the glows, scanlines and animated scenery: smoother on older phones.</small>
      ${isIOS() ? `<small class="muted" style="display:block;margin-top:6px">
        No sound? On iPhone the game follows the silent switch.</small>` : ''}`;
    const level = document.createElement('div');
    level.id = 'plevel';
    level.style.marginTop = '10px';
    level.innerHTML = this.levelHtml(lb.levelProgress(this.profile.name || 'YOU'));
    who.insertBefore(this.nameInput(), who.querySelector('.row'));
    who.insertBefore(level, who.querySelector('.row'));
    wrap.appendChild(who);

    // For a glitch that never reached the Link Lost screen: a dead sound, a
    // phone that went to sleep, a drop the page was reloaded after.
    const diag = document.createElement('button');
    diag.className = 'textbtn';
    diag.dataset.action = 'copy-diag';
    diag.textContent = 'Copy diagnostics';
    wrap.appendChild(diag);

    const credit = document.createElement('div');
    credit.className = 'credit';
    credit.innerHTML = 'Made in Milano with <span class="heart">&#10084;</span>';
    wrap.appendChild(credit);
    return wrap;
  }

  /* ---------------------------------------------------------------- */
  /* How to play                                                       */

  screenHowto() {
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel('HOW TO PLAY', { scale: 3 }));

    // Crates by stage. MULTIBALL is dealt everywhere, so it is told once.
    const multi = itemById('multi');
    const crateItem = (i) => `<li style="margin-top:3px">${crateName(i)} — ${esc(i.blurb)}</li>`;
    const crateList = (list) => `<ul style="margin:4px 0 0;padding:0;list-style:none">${list}</ul>`;
    const items = `<p style="margin-top:6px">${crateName(multi)} — ${esc(multi.blurb)}</p>`
      + STAGES.map((st) => `
        <p style="margin-top:8px"><b style="color:${st.accent}">${esc(st.name)}</b></p>
        ${crateList(st.items.filter((id) => id !== 'multi').map((id) => crateItem(itemById(id))).join(''))}`).join('');
    const chars = CHARACTERS.map((c) =>
      `<li><b>${esc(c.name)}</b> — ${esc(c.special.name)}: ${esc(c.special.desc)}</li>`).join('');

    // One short panel a topic, play first and connecting after; the long
    // tails (every crate, what happens when things go wrong) sit in folds.
    const panels = [
      `<h3>Controls</h3>
      <p>Slide your thumb anywhere to move. The middle of the paddle sends the ball
      straight, the edges send it wide. Moving as you hit adds spin.</p>`,
      `<h3>Your special</h3>
      <p>Every return fills the strip inside your paddle. When the paddle blinks,
      <b>tap it</b> to fire. Space does it on a keyboard.</p>
      <ul style="margin:8px 0 0;padding-left:16px">${chars}</ul>`,
      `<h3>Crates</h3>
      <p>Hit one with the ball and the pickup is yours. Each stage deals four:
      ${crateName(multi)} everywhere, two classics that suit the place and one found
      nowhere else.</p>
      <details style="margin-top:4px">
        <summary><small>Every crate, by stage</small></summary>${items}
      </details>`,
      `<h3>Pressure</h3>
      <p>Past twenty returns the paddles shrink and the ball keeps speeding up.
      No rally lasts forever.</p>`,
      `<h3>Connecting</h3>
      <p><b>Same WiFi:</b> one hosts and shows a code, the other scans it and shows
      the reply. No camera? Share or paste the codes through any chat app.</p>
      <p style="margin-top:8px"><b>Online:</b> send an invite through a chat app and paste
      the reply back. Mobile data often can&rsquo;t link two phones directly: try a WiFi
      or a hotspot.</p>
      <details style="margin-top:4px">
        <summary><small>If something goes wrong</small></summary>
        <h3 style="margin-top:4px">If the link drops</h3>
        <p>Both phones go straight back to connecting with your picks kept: one more
        handshake and you&rsquo;re back in the lobby.</p>
        <h3 style="margin-top:12px">Stepping away</h3>
        <p>A notification or an app switch pauses the match on both phones. It picks
        up with a countdown when you&rsquo;re back; after 30 seconds away it&rsquo;s
        called off. Both phones need an up-to-date game for this.</p>
      </details>`,
    ];
    for (const html of panels) {
      const panel = document.createElement('div');
      panel.className = 'panel';
      panel.innerHTML = html;
      fillGlyphs(panel);
      wrap.appendChild(panel);
    }

    const back = document.createElement('button');
    back.className = 'btn secondary';
    back.dataset.action = 'title';
    back.textContent = 'Back';
    wrap.appendChild(back);
    return wrap;
  }

  /* ---------------------------------------------------------------- */
  /* Leaderboard                                                       */

  screenBoard(data) {
    const tab = data.tab || 'standings';
    // Packed ahead of a Share tap; free when the history hasn't changed.
    this.app.prepareLeague();
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel('LEADERBOARD', { scale: 3 }));

    const tabs = document.createElement('div');
    tabs.className = 'tabs';
    tabs.innerHTML = [['standings', 'Standings'], ['recent', 'Recent'], ['heroes', 'Heroes']].map(([id, label]) =>
      `<button data-action="board-tab" data-tab="${id}" aria-selected="${tab === id}">${label}</button>`).join('');
    wrap.appendChild(tabs);

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = tab === 'heroes' ? this.heroesHtml(data)
      : tab === 'recent' ? this.recentHtml() : this.standingsHtml();
    wrap.appendChild(panel);

    const note = document.createElement('div');
    note.className = 'credit';
    note.textContent = cloud.leagueKey() ? 'Histories merge when you connect, and through the cloud'
      : 'Histories merge automatically when you connect';
    wrap.appendChild(note);

    // For friends who can't meet up: the whole history through a chat app,
    // or through the cloud league.
    const n = lb.allMatches().length;
    const leagueBox = document.createElement('div');
    leagueBox.className = 'panel tight';
    leagueBox.innerHTML = `
      <div class="title-bar">
        <h3>League</h3>
        <small class="muted">${n} match${n === 1 ? '' : 'es'} on this phone</small>
      </div>
      <p style="margin-top:4px"><small>Not meeting up? Share your league through any chat
        app; your friends import it and their tables catch up.</small></p>
      <div class="row" style="margin-top:8px">
        <button class="btn small secondary" data-action="share-league">Share league</button>
        <button class="btn small secondary" data-action="import-league">Import league</button>
      </div>
      <div id="cloud-box">${this.cloudHtml()}</div>`;
    wrap.appendChild(leagueBox);

    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `
      <button class="btn secondary" data-action="title">Back</button>
      <button class="btn small danger" data-action="wipe">Clear</button>`;
    wrap.appendChild(row);

    // The match list as a table, for a bug report or a balance discussion.
    const out = document.createElement('div');
    out.className = 'row';
    out.innerHTML = `
      <button class="textbtn" data-action="copy-history" data-names="no">Copy history</button>
      <button class="textbtn" data-action="copy-history" data-names="yes">Copy with names</button>`;
    wrap.appendChild(out);
    return wrap;
  }

  /**
   * Cloud sync, at the foot of the League panel, in a build that knows a
   * Worker. Off, it says what it is and offers to start a league — or to join
   * the one a friend's phone mentioned. On, it says which league, how fresh,
   * and what is waiting to go up.
   */
  cloudHtml() {
    if (!cloud.cloudReady()) return '';
    const s = cloud.cloudStatus();
    const offer = this.app.cloudOffer;
    const join = offer ? `
      <div class="row" style="margin-top:8px">
        <button class="btn small secondary" data-action="cloud-join">Join ${esc(offer.label)}</button>
      </div>` : '';
    if (!s.key) {
      return `
        <div class="title-bar" style="margin-top:14px">
          <h3>Cloud sync</h3>
          <small class="muted">off</small>
        </div>
        <p style="margin-top:4px"><small>Keep the league online too: every phone in it catches up
          whenever it has internet, without meeting, and a lost phone gets it all back. No accounts
          &mdash; friends join by playing you or importing your league. Names and scores are kept on
          RoGuPong&rsquo;s server.</small></p>
        ${join}
        <div class="row" style="margin-top:8px">
          <button class="btn small secondary" data-action="cloud-start">
            ${offer ? 'Start a new league' : 'Start a cloud league'}</button>
        </div>`;
    }
    const when = s.syncing ? 'Syncing&hellip;'
      : !navigator.onLine ? 'Offline &mdash; it syncs when you&rsquo;re back online'
        : s.failure ? `Couldn&rsquo;t sync (${esc(s.failure)}) &mdash; it tries again by itself`
          : s.at ? `Synced ${madeAgo(Date.now() - s.at)}` : 'Not synced yet';
    const counts = [
      s.last != null ? `${s.last} match${s.last === 1 ? '' : 'es'} in the league` : null,
      s.waiting ? `${s.waiting} to send` : null,
    ].filter(Boolean).join(' &middot; ');
    return `
      <div class="title-bar" style="margin-top:14px">
        <h3>Cloud sync</h3>
        <small class="muted">league #${esc(s.tag)}</small>
      </div>
      <p style="margin-top:4px"><small class="${s.failure && !s.syncing ? 'warn' : ''}">${when}</small>
        ${counts ? `<br><small class="muted">${counts}</small>` : ''}</p>
      <p style="margin-top:4px"><small>Friends join by playing you or importing your league.</small></p>
      <div class="row" style="margin-top:8px">
        <button class="btn small secondary" data-action="cloud-sync"${s.syncing ? ' disabled' : ''}>Sync now</button>
        <button class="btn small secondary" data-action="cloud-leave">Leave</button>
      </div>
      ${join}`;
  }

  /**
   * Win rates per hero, strongest first. With two friends the samples are
   * tiny and a hero's numbers are partly its player's, so rates wait for
   * HERO_MIN matches, a verdict waits for the numbers to be clear, and a tap
   * splits a hero by player.
   */
  heroesHtml({ hero: open, allBalances }) {
    // Once a patch has changed the roster, older matches say little about
    // the heroes as they are now — so they are left out unless asked for.
    const patched = lb.balancesSeen().some((b) => b !== BALANCE);
    const current = patched && !allBalances;
    const stats = lb.heroStats(current ? BALANCE : null);
    const none = () => ({ played: 0, won: 0, pointsFor: 0, pointsAgainst: 0, players: new Map() });
    const rated = (r) => (r.played >= lb.HERO_MIN ? 1 : 0);
    const rows = CHARACTERS.map((c) => ({ ...none(), ...stats.get(c.id), c }))
      .sort((a, b) => rated(b) - rated(a) || (rated(a) ? b.won / b.played - a.won / a.played : 0));

    const filter = patched ? `
      <div class="title-bar" style="margin-bottom:6px">
        <small class="muted">${current ? 'Since the last balance patch' : 'Every balance version'}</small>
        <button class="btn small secondary" style="width:auto" data-action="board-balance">
          ${current ? 'Show all' : 'Since the patch'}</button>
      </div>` : '';
    if (!rows.some((r) => r.played)) {
      return `${filter}<p class="center">No matches between two different heroes yet.</p>`;
    }

    const pct = (part, whole, played) => (played >= lb.HERO_MIN && whole ? `${Math.round(part / whole * 100)}%` : '&mdash;');
    const cells = (r) => `
      <td class="num">${r.won}</td>
      <td class="num">${r.played - r.won}</td>
      <td class="num">${pct(r.won, r.played, r.played)}</td>
      <td class="num">${pct(r.pointsFor, r.pointsFor + r.pointsAgainst, r.played)}</td>`;
    const VERDICT = {
      strong: '<small class="verdict-strong">looks strong</small>',
      weak: '<small class="verdict-weak">looks weak</small>',
      early: '<small class="muted">too early to tell</small>',
    };
    const me = this.profile.name;
    const body = rows.map((r) => {
      const isOpen = open === r.c.id;
      const verdict = VERDICT[lb.heroVerdict(r.won, r.played)];
      let html = `
        <tr class="hero" data-action="board-hero" data-hero="${esc(r.c.id)}" aria-expanded="${isOpen}">
          <td><b style="color:${r.c.color2}">${esc(r.c.name)}</b> <small>${isOpen ? '&#9662;' : '&#9656;'}</small>
            ${verdict ? `<br>${verdict}` : ''}</td>
          ${cells(r)}
        </tr>`;
      if (isOpen) {
        const players = [...r.players.values()].sort((a, b) => b.played - a.played || a.name.localeCompare(b.name));
        html += players.length
          ? players.map((p) => `
            <tr class="split${p.name === me ? ' me' : ''}"><td>${esc(p.name)}
              <br><small class="mastery">${lb.starsOf(lb.mastery(p.name, r.c.id).stars)}</small></td>${cells(p)}</tr>`).join('')
          : `<tr class="split"><td colspan="5"><small>Nobody has played ${esc(r.c.name)} here yet</small></td></tr>`;
      }
      return html;
    }).join('');

    return `${filter}<table>
      <thead><tr>
        <th>Hero</th><th class="num">W</th><th class="num">L</th>
        <th class="num">Win%</th><th class="num">Pts%</th>
      </tr></thead><tbody>${body}</tbody></table>
      <p style="margin-top:10px"><small>Pts% is the share of points won; mirror matches
        are left out and rates show from ${lb.HERO_MIN} matches. A hero's record is partly
        its player's: tap one to split it by player.</small></p>`;
  }

  standingsHtml() {
    const rows = lb.standings();
    if (!rows.length) return '<p class="center">No matches yet. Go and play one.</p>';
    const me = this.profile.name;
    const medal = (i) => (i < 3 ? `<span class="medal-${i + 1}">${['1ST', '2ND', '3RD'][i]}</span>` : `${i + 1}TH`);
    return `<table>
      <thead><tr>
        <th>#</th><th>Player</th><th class="num">W</th><th class="num">L</th>
        <th class="num">Win%</th><th class="num">Diff</th><th class="num">Best</th>
      </tr></thead><tbody>
      ${rows.map((r, i) => `
        <tr class="${r.name === me ? 'me' : ''}">
          <td class="rank">${medal(i)}</td>
          <td><b>${esc(r.name)}</b> <small>${this.lvTag(lb.levelProgress(r.name).level)}</small>${this.standingsSub(r)}</td>
          <td class="num">${r.won}</td>
          <td class="num">${r.lost}</td>
          <td class="num">${Math.round(r.winRate * 100)}%</td>
          <td class="num">${r.diff > 0 ? '+' : ''}${r.diff}</td>
          <td class="num">${r.bestRally}</td>
        </tr>`).join('')}
      </tbody></table>${this.rivalsHtml()}`;
  }

  /** The friends I have played, most-played first, with where each rivalry stands. */
  rivalsHtml() {
    const list = lb.rivals(this.profile.name || 'YOU');
    if (!list.length) return '';
    return `<h3 style="margin-top:14px">Your rivals</h3>
      <table style="margin-top:6px"><tbody>${list.map((r) => `
        <tr>
          <td><b>${esc(r.them)}</b><br><small class="warn">${r.name}</small></td>
          <td class="num"><small>${r.played} played<br>${r.won}&ndash;${r.lost}</small></td>
          <td class="num"><small class="muted">${r.next ? `${r.next.name}<br>at ${r.next.at}` : 'top rank'}</small></td>
        </tr>`).join('')}
      </tbody></table>`;
  }

  /** Under a lobby name: "LV 12 · ACE". */
  levelLine(name) {
    const { level } = lb.levelProgress(name);
    const rank = lb.titleFor(level);
    return `<small>${this.lvTag(level)}${rank ? ` <span class="muted">${rank}</span>` : ''}</small>`;
  }

  /** "⚔️ ARCH RIVALS · 34 matches · 18–16 · NEMESES at 75", from my side. */
  rivalryHtml(them) {
    const r = lb.rivalry(this.profile.name || 'YOU', them);
    if (r.rank < 0) return `<span class="muted">${badge('swords')} Your first match together</span>`;
    return `${badge('swords')} <b class="warn">${r.name}</b>
      <span class="muted">&middot; ${r.played} match${r.played === 1 ? '' : 'es'} &middot; ${r.won}&ndash;${r.lost}${
  r.next ? ` &middot; ${r.next.name} at ${r.next.at}` : ''}</span>`;
  }

  /** Under a Standings name: the favourite hero, then a badge per flair track reached. */
  standingsSub(r) {
    const tiers = lb.flairTiers(r.name);
    const badges = lb.TRACKS.filter((t) => tiers[t.id])
      .map((t) => `<span style="white-space:nowrap" title="${esc(lb.tierLabel(t, tiers[t.id]))}">${badge(t.badge)}${'I'.repeat(tiers[t.id])}</span>`);
    const parts = [r.topChar ? esc(charById(r.topChar).name) : '', badges.join(' ')].filter(Boolean);
    return parts.length ? `<br><small>${parts.join(' &middot; ')}</small>` : '';
  }

  recentHtml() {
    const recent = lb.recentMatches(15);
    if (!recent.length) return '<p class="center">Nothing played yet.</p>';
    return `<table><tbody>${recent.map((m) => {
      const [a, b] = m.players;
      const when = new Date(m.at || Date.now());
      const day = when.toLocaleDateString(undefined, { day: '2-digit', month: 'short' });
      return `<tr>
        <td><b class="${m.winner === 0 ? 'warn' : ''}">${esc(a.name)}</b>
            <small class="muted"> ${esc(charById(a.char).name)}</small></td>
        <td class="num"><b>${m.score[0]}&ndash;${m.score[1]}</b></td>
        <td><b class="${m.winner === 1 ? 'warn' : ''}">${esc(b.name)}</b>
            <small class="muted"> ${esc(charById(b.char).name)}</small></td>
        <td class="num"><small>${day}<br>${m.bestRally || 0} rally</small></td>
      </tr>`;
    }).join('')}</tbody></table>`;
  }

  /* ---------------------------------------------------------------- */
  /* Connect                                                           */

  screenConnect({ online = false } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel('TWO PLAYERS', { scale: 3 }));

    // Before connecting is the moment to fix a missing name: in the lobby it
    // already takes leaving and reconnecting.
    if (lb.isStandInName(this.profile.name)) {
      const who = document.createElement('div');
      who.className = 'panel tight notice';
      who.innerHTML = `
        <h3 class="warn">Who&rsquo;s playing?</h3>
        <p style="margin:4px 0 8px">Type your name, so the leaderboard can tell you apart.
        Without one you share a stand-in with every nameless player.</p>`;
      who.appendChild(this.nameInput());
      wrap.appendChild(who);
    }

    const tabs = document.createElement('div');
    tabs.className = 'tabs';
    tabs.innerHTML = `
      <button data-action="connect-mode" data-mode="wifi" aria-selected="${!online}">Same WiFi</button>
      <button data-action="connect-mode" data-mode="online" aria-selected="${online}">Online</button>`;
    wrap.appendChild(tabs);

    const panel = document.createElement('div');
    panel.className = 'panel';
    // Online, the codes travel through a chat app: no camera, no shared WiFi.
    // A call alongside is how the players talk — the game has no voice of
    // its own — and it keeps its music down for one.
    panel.innerHTML = online ? `
      <p>Not on the same WiFi? Swap two codes through any chat app: an invite out,
      a reply back.</p>
      <div style="display:flex;flex-direction:column;gap:10px;margin-top:12px">
        <button class="btn" data-action="host">Send an invite</button>
        <button class="btn secondary" data-action="join">I got an invite</button>
      </div>
      <details style="margin-top:4px">
        <summary><small>Tips for playing online</small></summary>
        <p><small>Keep your usual WhatsApp or FaceTime call going alongside to talk
        while you play; the game turns its music down for it.</small></p>
        <p style="margin-top:6px"><small>There&rsquo;s no relay server in between, so
        mobile data often can&rsquo;t link two phones directly. If yours won&rsquo;t,
        try a WiFi or a phone hotspot.</small></p>
      </details>${inAppNote()}` : `
      <p>Both phones on the <b>same WiFi</b>. One hosts, the other joins.</p>
      <p style="margin-top:8px"><small><b>iPhone?</b> Let the Android phone host; the
      iPhone joins straight from its Camera app.</small>${localNetworkNote()}</p>
      <div style="display:flex;flex-direction:column;gap:10px;margin-top:12px">
        <button class="btn" data-action="host">Host a match</button>
        <button class="btn secondary" data-action="join">Join a match</button>
      </div>
      ${scannerSupported() || isIOS() ? '' :
        '<p class="warn" style="margin-top:10px">This browser has no QR scanner, so you will be swapping codes by copy and paste. Chrome on Android has one.</p>'}`;
    wrap.appendChild(panel);

    const back = document.createElement('button');
    back.className = 'btn secondary';
    back.dataset.action = 'title';
    back.textContent = 'Back';
    wrap.appendChild(back);
    return wrap;
  }

  /**
   * Shared layout for both sides of the handshake. Online the code travels
   * through a chat app, so Share and Copy lead and the QR folds away. After a
   * drop (`rejoin`) the screen says what happened above it all. `later` is
   * what to try once the step has taken a while: hidden until then
   * (showLater), or shown from the start once it has (`slow`). `extra` goes in
   * below the code.
   */
  signalScreen({
    title, step, steps, instruction, code, showCamera, actions, status, asLink,
    online, rejoin, later, slow, extra,
  }) {
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel(rejoin ? 'RECONNECTING' : title, { scale: 2 }));

    const dots = document.createElement('div');
    dots.className = 'steps';
    dots.innerHTML = Array.from({ length: steps }, (_, i) =>
      `<span class="${i <= step ? 'on' : ''}"></span>`).join('');
    wrap.appendChild(dots);

    if (rejoin) wrap.appendChild(this.rejoinPanel(rejoin));

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `<p>${instruction}</p>`;
    wrap.appendChild(panel);

    const makeVideo = (mini) => {
      const video = document.createElement('video');
      video.id = 'camera';
      video.playsInline = true;
      video.muted = true;
      if (mini) video.className = 'mini';
      return video;
    };
    if (showCamera && showCamera !== 'mini') wrap.appendChild(makeVideo(false));

    if (code && online) {
      // An invite shared as a link opens the game on the friend's phone and
      // joins by itself; a reply goes back as text, found in whatever
      // message it arrives in.
      const send = document.createElement('div');
      send.className = 'row';
      send.innerHTML = `
        ${navigator.share ? `<button class="btn" data-action="share-code" data-share="${asLink ? 'link' : 'text'}">
          Share ${asLink ? 'invite' : 'reply'}</button>` : ''}
        <button class="btn ${navigator.share ? 'secondary' : ''}" data-action="copy-code">
          Copy ${asLink ? 'link' : 'reply'}</button>`;
      wrap.appendChild(send);
      const details = document.createElement('details');
      details.innerHTML = '<summary><small>Show it as a QR code or text</small></summary>';
      details.appendChild(this.qrBox(code, asLink));
      const raw = document.createElement('div');
      raw.className = 'code-box';
      raw.id = 'rawcode';
      raw.style.marginTop = '8px';
      raw.textContent = prettyCode(code);
      details.appendChild(raw);
      wrap.appendChild(details);
    } else if (code) {
      wrap.appendChild(this.qrBox(code, asLink));

      const details = document.createElement('details');
      // navigator.share hands the code to any chat app in one tap; an invite
      // shared that way is a link, so the friend just taps it and the game
      // joins itself.
      const shareBtn = navigator.share
        ? `<button class="btn small secondary" data-action="share-code" data-share="${asLink ? 'link' : 'text'}">Share</button>`
        : '';
      details.innerHTML = `<summary><small>Can't scan? Send the code instead</small></summary>
        <div class="code-box" id="rawcode">${esc(prettyCode(code))}</div>
        <div class="row" style="margin-top:8px">
          ${shareBtn}
          <button class="btn small secondary" data-action="copy-code">Copy code</button>
        </div>`;
      wrap.appendChild(details);

      if (showCamera === 'mini') wrap.appendChild(makeVideo(true));
    }

    if (extra) wrap.appendChild(extra);

    if (status) {
      const st = document.createElement('div');
      st.className = 'status';
      st.innerHTML = `<span class="dot ${status.kind || ''} ${status.pulse ? 'pulse' : ''}"></span>`
        + `<span id="hs-status">${esc(status.text)}</span>`;
      wrap.appendChild(st);
    }

    if (later) {
      const box = document.createElement('div');
      box.id = 'hs-later';
      box.className = 'panel tight notice';
      box.hidden = !slow;
      box.innerHTML = later;
      wrap.appendChild(box);
    }

    const row = document.createElement('div');
    row.style.display = 'flex';
    row.style.flexDirection = 'column';
    row.style.gap = '10px';
    row.innerHTML = actions;
    wrap.appendChild(row);
    return wrap;
  }

  /** A handshake code as a QR, or word that it is too long for one. */
  qrBox(code, asLink) {
    const box = document.createElement('div');
    box.className = 'qr-wrap';
    const canvas = document.createElement('canvas');
    const size = Math.min(this.root.clientWidth - 70, 320);
    // The invite goes in as a link so any phone's built-in camera can open
    // it; the reply stays a bare code, because it is only ever read by the
    // scanner inside the game and following a link would navigate the host
    // away from its own live connection.
    const payload = asLink ? inviteLink(code) : code;
    let drawn = true;
    try {
      drawQrToCanvas(canvas, payload, size, { ecl: asLink ? 'L' : 'M' });
    } catch {
      drawn = false;
    }
    const hint = document.createElement('div');
    hint.className = 'qr-hint';
    if (drawn) {
      canvas.style.width = size + 'px';
      canvas.style.height = size + 'px';
      box.appendChild(canvas);
      hint.textContent = asLink
        ? 'Any camera app can read this — including the iPhone Camera'
        : 'Point the other phone at this';
    } else {
      hint.textContent = 'This code is too long for a QR — send it with the button below.';
    }
    box.appendChild(hint);
    return box;
  }

  /**
   * Back in the handshake after a drop: what happened, and that the match —
   * or, between matches, the lobby — waits as it was. The whole story — the
   * Link Lost screen's facts and the diagnostics button — folds away under it.
   */
  rejoinPanel({ name, drop }) {
    const panel = document.createElement('div');
    panel.className = 'panel tight notice';
    const facts = drop?.facts || [];
    const kept = drop?.kept;
    const withThem = name ? ` with ${esc(name)}` : '';
    panel.innerHTML = `
      <h3 class="warn">Link dropped</h3>
      <p style="margin-top:4px">${esc(drop?.text || 'The connection dropped.')} ${kept
        ? `Connect again and the match picks up where it stopped: you ${kept[0]}, ${esc(name || 'your friend')} ${kept[1]}.`
        : `Connect again to pick up where you left off${withThem} &mdash; your picks, the stage and the
          rules are kept.`}</p>
      <details style="margin-top:6px">
        <summary><small>What happened</small></summary>
        ${facts.length ? `<table style="margin-top:6px"><tbody>${facts.map(([k, v]) => `
          <tr><td class="muted">${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</tbody></table>` : ''}
        ${drop?.hint ? `<p style="margin-top:6px"><small>${esc(drop.hint)}</small></p>` : ''}
        <button class="textbtn" data-action="copy-diag">Copy diagnostics</button>
      </details>`;
    return panel;
  }

  /** A handshake screen's way out: back to the connect screen, or — reconnecting — to the title. */
  cancelButton(rejoin) {
    return rejoin
      ? '<button class="btn secondary" data-action="leave">Leave</button>'
      : '<button class="btn secondary" data-action="cancel">Cancel</button>';
  }

  screenHost(data) {
    const { online, rejoin, slow } = data;
    const common = { online, rejoin, slow, steps: 3 };
    if (data.stage === 'making') {
      return this.signalScreen({
        ...common,
        title: online ? 'ONLINE INVITE' : 'HOSTING',
        step: 0,
        instruction: online
          ? 'Asking the internet where this phone can be reached&hellip;'
          : 'Working out how this phone can be reached on the WiFi&hellip;',
        status: { text: 'Preparing invite', kind: 'warn', pulse: true },
        actions: this.cancelButton(rejoin),
      });
    }
    if (data.stage === 'waiting') {
      return this.signalScreen({
        ...common,
        title: online ? 'ONLINE INVITE' : 'HOSTING',
        step: 2,
        instruction: online
          ? 'Got the reply. Finding a way through to your friend&rsquo;s phone&hellip;'
          : 'Got the reply. Shaking hands over the WiFi&hellip;' + localNetworkNote(),
        status: { text: 'Connecting', kind: 'warn', pulse: true },
        later: `<p><small>${online
          ? 'This is taking a while. Your friend&rsquo;s game has to be open on their screen to '
            + 'answer &mdash; an iPhone left in the chat app can&rsquo;t. Beyond that, some networks '
            + '&mdash; mobile data especially &mdash; can&rsquo;t connect two phones directly. If it '
            + 'doesn&rsquo;t work, try with one of you on a WiFi or a phone hotspot.'
          : 'This is taking a while. Both phones need to be on the same WiFi, and some guest '
            + 'networks block phones from each other &mdash; a personal hotspot gets around that.'}</small></p>
          <button class="btn small secondary" style="margin-top:8px" data-action="retry">Try again</button>`,
        actions: this.cancelButton(rejoin),
      });
    }
    if (online) return this.onlineInvite(data);
    // The camera runs while the invite is on screen: the moment the friend's
    // reply code exists, pointing this phone at it is the whole remaining job.
    const scanning = scannerSupported();
    return this.signalScreen({
      ...common,
      title: 'HOSTING',
      step: 0,
      instruction: 'Show this to your friend. <b>On an iPhone</b> they just open the '
        + 'Camera app, point it here and tap the banner. On Android they tap '
        + '<b>Join</b> in the game. '
        + (scanning
          ? 'When their reply code appears, point this phone at it — it connects by itself.'
          : 'They will show you a reply code to enter back.'),
      code: data.code,
      asLink: true,
      showCamera: scanning ? 'mini' : false,
      status: scanning
        ? { text: 'Watching for their reply', kind: 'warn', pulse: true }
        : { text: 'Waiting for a reply', kind: 'warn', pulse: true },
      actions: `
        <button class="btn ${scanning ? 'secondary' : ''}" data-action="paste-answer">
          ${scanning ? 'Paste the reply instead' : 'Enter their reply'}</button>
        ${this.cancelButton(rejoin)}`,
    });
  }

  /**
   * The online invite: send it, then paste the reply that comes back — both
   * on one screen, since the host spends the time in between in a chat app.
   * Coming back to the game points at the Paste button (App.offerPaste).
   */
  onlineInvite({ code, rejoin, slow }) {
    const paste = document.createElement('div');
    paste.className = 'panel tight';
    paste.innerHTML = '<p style="margin-bottom:8px"><b>Got their reply?</b> Paste it here &mdash; the whole message is fine.</p>';
    paste.appendChild(this.pasteArea('use-answer', { label: 'Paste their reply', primary: true }));
    return this.signalScreen({
      online: true, rejoin, slow,
      title: 'ONLINE INVITE',
      step: 0, steps: 3,
      instruction: '<b>1.</b> Send this invite to your friend &mdash; tap <b>Share invite</b> and pick '
        + 'your chat. <b>2.</b> They tap it, and their game makes a reply for them to send back. '
        + '<b>3.</b> Paste the reply below as soon as it arrives, and you&rsquo;re connected.',
      code,
      asLink: true,
      extra: paste,
      status: { text: 'Waiting for their reply', kind: 'warn', pulse: true },
      later: `<p><small>This invite has been waiting a while, and an old one may no longer reach
          this phone. If your friend hasn&rsquo;t opened it yet, send them a fresh one.</small></p>
        <button class="btn small secondary" style="margin-top:8px" data-action="retry">New invite</button>`,
      actions: this.cancelButton(rejoin),
    });
  }

  /**
   * The box a code gets pasted into. A paste is the submit: a complete code is
   * unmistakable, so there is nothing to confirm. The clipboard button saves
   * even the long-press when the browser allows reading it. Handshake codes
   * unless `found` says what else to look for.
   */
  pasteArea(action, {
    found = (text) => CODE_RE.test(extractCode(text)), placeholder = 'RGP…',
    label = 'Paste from clipboard', primary = false,
  } = {}) {
    const box = document.createElement('div');
    box.style.display = 'flex';
    box.style.flexDirection = 'column';
    box.style.gap = '8px';
    const ta = document.createElement('textarea');
    ta.id = 'paste-input';
    ta.placeholder = placeholder;
    ta.autocapitalize = 'characters';
    ta.spellcheck = false;
    ta.addEventListener('input', (e) => {
      if (e.inputType !== 'insertFromPaste') return;
      if (found(ta.value)) this.app.handleAction(action);
    });
    box.appendChild(ta);
    if (navigator.clipboard?.readText) {
      const btn = document.createElement('button');
      btn.id = 'clip-paste';
      btn.className = primary ? 'btn' : 'btn small secondary';
      btn.dataset.action = 'clip-paste';
      btn.dataset.next = action;
      btn.textContent = label;
      box.appendChild(btn);
    }
    return box;
  }

  screenJoin(data) {
    const { online, rejoin, slow } = data;
    const common = { online, rejoin, slow, steps: 3 };
    if (data.stage === 'making') {
      return this.signalScreen({
        ...common,
        title: 'JOINING',
        step: 1,
        instruction: 'Code read. Writing your reply&hellip;',
        status: { text: 'Preparing reply', kind: 'warn', pulse: true },
        actions: this.cancelButton(rejoin),
      });
    }
    if (data.stage === 'reply') {
      // An online invite says when it was made. One that has sat around may
      // no longer reach the phone that made it, which is worth saying before
      // anyone waits on it.
      const age = data.inviteAt != null ? Date.now() - data.inviteAt : 0;
      const stale = age > STALE_INVITE
        ? `<small class="warn" style="display:block;margin-top:8px">This invite was made
          ${madeAgo(age)}. If you don&rsquo;t connect, ask for a fresh one.</small>`
        : '';
      // A player who came by an invite link skipped the connect screen and
      // its name box — and on an iPhone the link opened in Safari, which
      // keeps no name the home-screen app was given. The wait for the host
      // is the last moment a name can still make it into the hello.
      let who = null;
      if (lb.isStandInName(this.profile.name)) {
        who = document.createElement('div');
        who.className = 'panel tight notice';
        who.innerHTML = `
          <h3 class="warn">Who&rsquo;s playing?</h3>
          <p style="margin:4px 0 8px">Type your name while you wait, so the leaderboard can tell you apart.</p>`;
        who.appendChild(this.nameInput());
      }
      return this.signalScreen({
        ...common,
        title: 'YOUR REPLY',
        step: 1,
        // An iPhone stops a page the moment it leaves the screen, so a reply
        // sent from the chat app is only answered once its sender is back.
        // On the same WiFi this is where an iPhone browser's local-network
        // prompt comes up: the reply is made, and its checks go out.
        instruction: (online
          ? 'Now send this reply back to your friend straight away &mdash; tap <b>Share reply</b> and '
            + 'pick your chat &mdash; then <b>come back here</b> and keep this screen open. The games '
            + 'connect the moment they paste it, but only while yours is on screen to answer.'
            + inAppNote()
          : 'Now show <b>this</b> code to the host — their camera is already '
            + 'looking for it. If they can&rsquo;t scan, send it to them instead.'
            + localNetworkNote()) + stale,
        code: data.code,
        extra: who,
        status: {
          text: online ? 'Waiting for them to paste it' : 'Waiting for the host', kind: 'warn', pulse: true,
        },
        later: `<p><small>${online
          ? 'Still nothing? Keep this screen open &mdash; the link only comes up while your game is '
            + 'on screen. Check your friend got the reply &mdash; it works best pasted straight '
            + 'away. If their game says it couldn&rsquo;t connect, ask them for a fresh invite and '
            + 'start again.'
          : 'Taking a while? Make sure the host scanned this reply &mdash; their camera watches '
            + 'for it while their invite is on screen &mdash; or start again from their invite.'}</small></p>
          <button class="btn small secondary" style="margin-top:8px" data-action="retry">Start again</button>`,
        actions: this.cancelButton(rejoin),
      });
    }
    if (data.stage === 'paste') {
      // An invite the Camera app reads opens in the browser, which keeps its
      // own name, history and offline copy apart from a home-screen install.
      // The link can be copied instead, and this box takes it whole.
      const toApp = !navigator.standalone ? '' : online
        ? ' To play here instead, long-press the invite in your chat, copy it and paste it here.'
        : ' To play here instead, copy the invite link &mdash; long-press the Camera&rsquo;s banner, '
          + 'or have it sent to you as a message &mdash; and paste it here.';
      const iosNote = isIOS()
        ? `<small style="display:block;margin-top:8px">On iPhone, invites ${online ? 'you tap' : 'scanned with the Camera app'}
          open in Safari (or your default browser), not in the home-screen app.${toApp}</small>`
        : '';
      const wrap = this.signalScreen({
        ...common,
        title: online ? 'ONLINE INVITE' : 'PASTE CODE',
        step: 0,
        instruction: (online
          ? 'Paste the invite your friend sent &mdash; the whole message is fine. (Tapping the '
            + 'invite in your chat does this for you.)'
          : 'Paste the code your friend sent you — it connects as soon as it lands.') + iosNote
          + (online ? inAppNote() : ''),
        actions: `
          <button class="btn" data-action="use-pasted">Connect</button>
          ${this.cancelButton(rejoin)}`,
      });
      wrap.insertBefore(this.pasteArea('use-pasted'), wrap.lastChild);
      return wrap;
    }
    return this.signalScreen({
      ...common,
      title: 'JOINING',
      step: 0,
      instruction: 'Point your camera at the code on the host&rsquo;s phone.',
      showCamera: true,
      status: { text: 'Looking for a code', kind: 'warn', pulse: true },
      actions: `
        <button class="btn secondary" data-action="join-paste">Paste it instead</button>
        ${this.cancelButton(rejoin)}`,
    });
  }

  /** Shown when the host has to type in a reply by hand. */
  screenPasteAnswer({ rejoin } = {}) {
    const wrap = this.signalScreen({
      rejoin,
      title: 'PASTE REPLY',
      step: 1, steps: 3,
      instruction: 'Paste the reply code from your friend&rsquo;s phone.',
      actions: `
        <button class="btn" data-action="use-answer">Connect</button>
        <button class="btn secondary" data-action="host-back">Back</button>`,
    });
    wrap.insertBefore(this.pasteArea('use-answer'), wrap.lastChild);
    return wrap;
  }

  /** Import league: a history a friend shared, merged into this phone's. */
  screenLeague() {
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel('IMPORT LEAGUE', { scale: 2 }));

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `<p>Paste the league a friend shared &mdash; the whole message is fine.
      Its matches join your leaderboard. Nothing on this phone is replaced or removed.</p>`;
    wrap.appendChild(panel);
    wrap.appendChild(this.pasteArea('use-league', { found: (text) => !!findLeagueCode(text), placeholder: 'RGL…' }));

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.flexDirection = 'column';
    actions.style.gap = '10px';
    actions.innerHTML = `
      <button class="btn" data-action="use-league">Import</button>
      <button class="btn secondary" data-action="board">Back</button>`;
    wrap.appendChild(actions);
    return wrap;
  }

  /* ---------------------------------------------------------------- */
  /* Lobby                                                             */

  screenLobby(data) {
    const {
      isHost, myChar, theirChar, theirName, theirReady, theirAway, myReady, myFlair, flairProgress,
      night, nightOK, chrome,
      stage, crates, target, party, rtt, laggy, online, protocol, theirProtocol,
    } = data;
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel('CHOOSE YOUR FIGHTER', { scale: 2 }));

    // Away: their game is off their screen — sharing a code from a chat app,
    // say. The lobby waits for them.
    const versus = document.createElement('div');
    versus.className = 'panel tight';
    versus.innerHTML = `
      <div class="status" style="justify-content:space-between;align-items:flex-start">
        <span><span class="dot ok" style="margin-right:8px"></span>${esc(this.profile.name || 'YOU')}
          <br>${this.levelLine(this.profile.name || 'YOU')}</span>
        <span class="${laggy ? 'warn' : 'muted'}" id="lobby-rtt">${rtt ? rtt + 'ms' : 'linked'}</span>
        <span style="text-align:right">${esc(theirName || 'FRIEND')}${theirAway ? ' <span class="warn">(away)</span>' : ''}<span
          class="dot ${theirReady && !theirAway ? 'ok' : 'warn'}" style="margin-left:8px"></span>
          <br>${this.levelLine(theirName || 'FRIEND')}</span>
      </div>
      <div class="center" style="margin-top:8px"><small>${this.rivalryHtml(theirName || 'FRIEND')}</small></div>`;
    wrap.appendChild(versus);

    // Online, a round trip of a tenth of a second or more is ordinary. The
    // game makes up for it, but a rally still runs a touch behind.
    if (laggy) {
      const note = document.createElement('div');
      note.className = 'panel tight notice';
      note.innerHTML = `<h3 class="warn">Laggy connection</h3>
        <p style="margin-top:4px">The game makes up for the delay, but fast rallies can still feel a
        step behind. ${online ? 'A WiFi usually beats mobile data.' : 'Moving closer to the WiFi router can help.'}</p>`;
      wrap.appendChild(note);
    }

    // A phone on an older cached build — loaded on a WiFi with no internet —
    // still plays, but can't show everything a newer one can. Say which phone
    // needs the update and what reloading it takes; the match itself carries on
    // with the crates both can draw.
    if (theirProtocol != null && theirProtocol !== protocol) {
      const theirsOlder = theirProtocol < protocol;
      const who = esc(theirName || 'your friend');
      const notice = document.createElement('div');
      notice.className = 'panel tight notice';
      // An older host runs the match on its own rules, so only a host can
      // promise what stays off.
      const crateNote = isHost
        ? 'the newest crates and moves stay off — their phone might not be able to show them'
        : 'their older game picks the crates and plays the old hero balance';
      notice.innerHTML = theirsOlder
        ? `<h3 class="warn">${who}&rsquo;s game is out of date</h3>
          <p style="margin-top:4px">You can still play, but ${crateNote}. Once their
          phone has internet, they can reload RoGuPong to update it, then you reconnect.</p>`
        : `<h3 class="warn">This phone&rsquo;s game is out of date</h3>
          <p style="margin-top:4px">${who} has a newer version. You can still play, but
          the newest crates and moves stay off. Once this phone has internet, reload
          RoGuPong to update it, then reconnect.</p>`;
      wrap.appendChild(notice);
    }

    // The leaderboard knows players only by name, so two phones with the same
    // one — or a stand-in every nameless player shares — merge into one row.
    const myName = this.profile.name;
    const nameIssues = [];
    if (lb.isStandInName(myName)) {
      nameIssues.push('<b>You have no name yet</b>, so your matches are saved under a stand-in '
        + 'that every nameless player shares.');
    }
    if (theirName && lb.isStandInName(theirName)) {
      nameIssues.push(`<b>Your friend has no name yet</b>, so their matches go under
        ${esc(theirName)}, a stand-in that every nameless player shares.`);
    } else if (theirName && theirName === myName) {
      nameIssues.push(`<b>You&rsquo;re both called ${esc(myName)}</b>, so the leaderboard will
        count you as one player.`);
    }
    if (nameIssues.length) {
      const notice = document.createElement('div');
      notice.className = 'panel tight notice';
      notice.innerHTML = `<h3 class="warn">Check your names</h3>
        ${nameIssues.map((t) => `<p style="margin-top:4px">${t}</p>`).join('')}
        <p style="margin-top:4px"><small>Names are set on the title screen. To fix one
        now, leave, change it and reconnect.</small></p>`;
      wrap.appendChild(notice);
    }

    const grid = document.createElement('div');
    grid.className = 'grid2';
    for (const c of CHARACTERS) {
      const cell = document.createElement('button');
      cell.className = 'fighter';
      cell.dataset.action = 'pick-char';
      cell.dataset.char = c.id;
      cell.setAttribute('aria-pressed', String(c.id === myChar));
      const cv = document.createElement('canvas');
      const px = 5;
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      cv.width = 11 * px * dpr;
      cv.height = 12 * px * dpr;
      cv.style.width = 11 * px + 'px';
      cv.style.height = 12 * px + 'px';
      const cx = cv.getContext('2d');
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cx.imageSmoothingEnabled = false;
      drawFighter(cx, c, (11 * px) / 2, (12 * px) / 2, px, 0);
      cell.appendChild(cv);
      const meta = document.createElement('div');
      meta.innerHTML = `
        <div class="nm" style="color:${c.color2}">${esc(c.name)}</div>
        <div class="ti">${esc(c.title)}</div>
        <div class="statbar" style="margin-top:6px">SIZE
          <span class="track"><span class="fill" style="width:${Math.round(c.paddle / 1.5 * 100)}%"></span></span></div>
        <div class="statbar">SPD
          <span class="track"><span class="fill" style="width:${Math.round(c.speed / 1.4 * 100)}%"></span></span></div>`;
      const m = lb.mastery(myName || 'YOU', c.id);
      const stars = document.createElement('div');
      stars.className = 'mastery';
      stars.title = m.next ? `${m.xp}/${m.next} XP to the next star` : 'Mastered';
      stars.textContent = lb.starsOf(m.stars);
      meta.appendChild(stars);
      cell.appendChild(meta);
      if (c.id === theirChar) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = 'THEM';
        cell.appendChild(tag);
      }
      grid.appendChild(cell);
    }
    wrap.appendChild(grid);

    // Once a player has a favourite, point at the hero they have played least.
    const mine = CHARACTERS.map((c) => ({ c, xp: lb.mastery(myName || 'YOU', c.id).xp }));
    const least = mine.reduce((a, b) => (b.xp < a.xp ? b : a));
    if (lb.levelProgress(myName || 'YOU').level >= 5 && least.c.id !== myChar
      && least.xp < Math.max(...mine.map((h) => h.xp)) / 4) {
      const nudge = document.createElement('p');
      nudge.className = 'center';
      nudge.innerHTML = `<small class="muted">Try <b style="color:${least.c.color2}">${esc(least.c.name)}</b>:
        your least-played hero</small>`;
      wrap.appendChild(nudge);
    }

    const chosen = charById(myChar);
    const info = document.createElement('div');
    info.className = 'panel tight';
    info.innerHTML = `
      <h3 style="color:${chosen.color2}">${esc(chosen.special.name)}</h3>
      <p style="margin-top:4px">${esc(chosen.special.desc)}</p>
      <p style="margin-top:6px"><small>${esc(chosen.blurb)}</small></p>`;
    wrap.appendChild(info);

    if (flairProgress) {
      const flairSel = document.createElement('div');
      flairSel.className = 'panel tight';
      // The looks you have to pick from, then one line per track: the tier
      // reached and what the next one asks.
      const { tiers, next, unlocked } = flairProgress;
      const goals = lb.TRACKS.map((t) => {
        const tier = tiers[t.id];
        const n = next[t.id];
        if (!n) return `<small class="muted">${badge(t.badge)} ${lb.tierLabel(t, tier)} &mdash; complete</small>`;
        const look = lb.FLAIRS.find((f) => f.track === t.id && f.tier === n.tier);
        const step = tier ? `${lb.tierLabel(t, tier)} &rarr; ${'I'.repeat(n.tier)}` : t.name;
        return `<small class="muted">${badge(tier ? t.badge : 'lock')} ${step}: ${esc(n.goal)}
          &middot; ${n.have}/${n.need}${look && tier ? ` &middot; unlocks ${esc(look.name)}` : ''}</small>`;
      });
      // Looks a level unlocks, while they are still to come.
      for (const f of lb.FLAIRS.filter((x) => x.level && !unlocked[x.id])) {
        goals.push(`<small class="muted">${badge('lock')} ${esc(f.name)}: ${esc(f.hint)} &middot; LV ${flairProgress.level}/${f.level}</small>`);
      }
      const chromeAt = lb.rewardLevel('chrome');
      const chromeOK = flairProgress.level >= chromeAt;
      if (!chromeOK) {
        goals.push(`<small class="muted">${badge('lock')} CHROME paddle: Reach level ${chromeAt} &middot; LV ${flairProgress.level}/${chromeAt}</small>`);
      }
      flairSel.innerHTML = `
        <div class="title-bar">
          <h3>Flair</h3>
          <small class="muted">earned by playing</small>
        </div>
        <div class="row" style="flex-wrap:wrap;gap:6px;margin:8px 0">${lb.FLAIRS.filter((f) => unlocked[f.id]).map((f) => `
          <button class="btn small ${f.id === myFlair ? '' : 'secondary'}"
            data-action="pick-flair" data-flair="${f.id}" title="${esc(f.hint)}">${esc(f.name)}</button>`).join('')}</div>
        ${chromeOK ? `<div class="row" style="margin:0 0 8px">
          <button class="btn small ${chrome ? '' : 'secondary'}" data-action="pick-chrome">CHROME paddle: ${chrome ? 'on' : 'off'}</button></div>` : ''}
        ${goals.join('<br>')}`;
      wrap.appendChild(flairSel);
    }

    const stageSel = document.createElement('div');
    stageSel.className = 'panel tight';
    const st = stageView(stage, night);
    // By night, from level 15: the host's to pick, for both phones.
    const nightRow = !isHost || !st.nightName ? ''
      : nightOK ? `<div class="row" style="margin-top:8px">
          <button class="btn small ${night ? '' : 'secondary'}" data-action="toggle-night">${night ? `${badge('moon')} By night` : 'By day'}</button></div>`
        : `<small class="muted" style="display:block;margin-top:8px">${
          lb.unlockedAt(lb.levelProgress(this.profile.name || 'YOU').level, 'night')
            ? 'By night: both phones need the latest version'
            : `${badge('lock')} By night at LV ${lb.rewardLevel('night')}`}</small>`;
    stageSel.innerHTML = `
      <div class="title-bar">
        <h3>Stage</h3>
        <small class="muted">${isHost ? 'your call' : 'host picks'}</small>
      </div>
      <div style="margin:8px 0"><b style="color:${st.accent}">${esc(st.name)}</b>
        <br><small>${esc(st.blurb)}</small></div>
      ${crates ? `<div style="display:flex;flex-wrap:wrap;gap:4px 14px;margin:0 0 10px;font-size:0.72rem;letter-spacing:0.06em">
        ${crates.map((id) => `<span style="white-space:nowrap">${crateName(itemById(id))}</span>`).join('')}</div>
      ${crates.length < st.items.length ? `<small class="muted" style="display:block;margin:-4px 0 10px">
        ${esc(st.items.filter((id) => !crates.includes(id)).map((id) => itemById(id).name).join(', '))}
        off until both phones run the same version</small>` : ''}`
    : `<small class="muted" style="display:block;margin:0 0 10px">Crates: the host&rsquo;s older game picks them</small>`}
      ${isHost ? `<div class="row">
        <button class="btn small secondary" data-action="cycle-stage">Next stage</button>
        <button class="btn small secondary" data-action="cycle-target">First to ${target}</button>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn small ${party ? '' : 'secondary'}" data-action="cycle-party">${party ? `${badge('party')} Party mode` : 'Classic mode'}</button>
      </div>${nightRow}` : `<small class="muted">First to ${target}${party ? ` · ${badge('party')} PARTY MODE` : ''}</small>`}`;
    fillGlyphs(stageSel);
    wrap.appendChild(stageSel);

    wrap.appendChild(this.emoteBar());

    const go = document.createElement('div');
    go.style.display = 'flex';
    go.style.flexDirection = 'column';
    go.style.gap = '10px';
    if (isHost) {
      go.innerHTML = `
        <button class="btn" data-action="start" ${theirReady ? '' : 'disabled'}>
          ${theirReady ? 'Start match' : 'Waiting for them…'}</button>
        <button class="btn secondary" data-action="leave">Leave</button>`;
    } else {
      go.innerHTML = `
        <button class="btn" data-action="ready"${myReady ? ' data-icon="check"' : ''}>${myReady ? 'Ready' : 'I am ready'}</button>
        <button class="btn secondary" data-action="leave">Leave</button>`;
    }
    wrap.appendChild(go);
    return wrap;
  }

  /* ---------------------------------------------------------------- */
  /* Results                                                           */

  screenResults(data) {
    const { rec, view, wantsRematch, theirRematch } = data;
    const won = rec.winner === view;
    const me = rec.players[view];
    const them = rec.players[1 - view];
    const h2h = lb.headToHead(me.name, them.name);

    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel(won ? 'WINNER' : 'DEFEAT', {
      scale: 4, color: won ? '#ffd93b' : '#9aa4c8',
    }));

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `
      <div class="center" style="font-size:2rem;font-weight:800;letter-spacing:.1em">
        ${rec.score[view]} &ndash; ${rec.score[1 - view]}
      </div>
      <div class="center" style="margin-top:6px">
        <small>${esc(me.name)} (${esc(charById(me.char).name)})
        vs ${esc(them.name)} (${esc(charById(them.char).name)})</small>
      </div>
      <table style="margin-top:12px">
        <tr><td>Longest rally</td><td class="num"><b>${rec.bestRally}</b></td></tr>
        <tr><td>Stage</td><td class="num">${esc((STAGES.find((s) => s.id === rec.stage) || STAGES[0]).name)}</td></tr>
        <tr><td>Head to head</td><td class="num">
          <b>${h2h.a}</b> &ndash; <b>${h2h.b}</b></td></tr>
        <tr><td>Rivalry</td><td class="num"><b class="warn">${lb.rivalry(me.name, them.name).name || ''}</b></td></tr>
      </table>`;
    wrap.appendChild(panel);

    // What the match earned, winner and loser alike. The bar fills from where
    // the match found you — from empty after a level-up — once per match, not
    // again on every redraw of this screen.
    const gained = lb.matchXp(rec, view);
    const now = lb.levelProgress(me.name);
    const was = lb.levelFor(Math.max(0, now.xp - gained));
    const up = now.level > was.level;
    const fresh = this.xpShown !== rec.id;
    this.xpShown = rec.id;
    const start = !fresh ? null : up ? 0 : was.need ? Math.round((100 * was.into) / was.need) : 100;
    const xp = document.createElement('div');
    xp.className = 'panel tight';
    xp.innerHTML = `${this.levelHtml(now, { title: up ? 'LEVEL UP! ' : '', fill: start })}
      <small class="muted">+${gained} XP this match</small>`;
    wrap.appendChild(xp);
    if (start != null) {
      const bar = xp.querySelector('.xpbar i');
      requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.width = `${bar.dataset.to}%`; }));
    }

    wrap.appendChild(this.emoteBar());

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.flexDirection = 'column';
    actions.style.gap = '10px';
    actions.innerHTML = `
      <button class="btn" data-action="rematch" ${wantsRematch ? 'disabled' : ''}>
        ${wantsRematch ? 'Waiting for them…' : theirRematch ? 'They want a rematch!' : 'Rematch'}</button>
      <button class="btn secondary" data-action="board">Leaderboard</button>
      <button class="btn secondary" data-action="leave">Back to title</button>`;
    wrap.appendChild(actions);
    return wrap;
  }

  /* ---------------------------------------------------------------- */
  /* Paused                                                            */

  /**
   * Mid-match, the friend's game left their screen: the court holds still
   * under this one while it waits for them. Shown over the match, not in
   * place of it — App keeps drawing the frozen court underneath — and the
   * seconds left are ticked in place, so a tap on an emote is never lost to a
   * redraw.
   */
  screenPaused({ name, left }) {
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel('PAUSED', { scale: 3 }));

    const who = esc(name || 'Your friend');
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `
      <p><b>${who} left the game for a moment.</b></p>
      <p style="margin-top:6px">The match waits, and picks up with a countdown once they&rsquo;re
        back. If they aren&rsquo;t back in <b id="away-left">${left}</b> seconds, it&rsquo;s
        called off.</p>
      <p style="margin-top:6px"><small>What you send here pops up on their screen when they return.</small></p>`;
    wrap.appendChild(panel);

    wrap.appendChild(this.emoteBar());

    const leave = document.createElement('button');
    leave.className = 'btn secondary';
    leave.dataset.action = 'leave';
    leave.textContent = 'Stop waiting';
    wrap.appendChild(leave);
    return wrap;
  }

  /** The pause screen's countdown, updated without redrawing the screen. */
  tickPause(left) {
    if (this.current !== 'paused') return;
    const el = document.getElementById('away-left');
    if (el && el.textContent !== String(left)) el.textContent = String(left);
  }

  /* ---------------------------------------------------------------- */
  /* Disconnected                                                      */

  /**
   * Why the link went, when, and whether either phone had left the screen —
   * enough to tell a WiFi problem from a paused phone at a glance, and the
   * Copy diagnostics button carries the rest to a bug report. A match called
   * off because a phone stayed away too long comes here too, under its own
   * title, and so does a handshake that never connected (Couldn't connect),
   * with a Try again. `next` picks the way on: 'retry' or 'rejoin'. A match
   * kept to pick up (`kept`, the score) makes Reconnect the first way on.
   */
  screenLost(data) {
    const { title = 'LINK LOST', text, facts = [], hint, next, kept } = data;
    const wrap = document.createElement('div');
    wrap.className = 'screen';
    wrap.appendChild(pixelLabel(title, { scale: 3, color: '#ff4d3d' }));
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = `
      <p><b>${esc(text || 'The connection dropped.')}</b></p>
      ${facts.length ? `<table style="margin-top:10px"><tbody>${facts.map(([k, v]) => `
        <tr><td class="muted">${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</tbody></table>` : ''}
      ${hint ? `<p style="margin-top:10px"><small>${esc(hint)}</small></p>` : ''}`;
    wrap.appendChild(panel);
    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.flexDirection = 'column';
    actions.style.gap = '10px';
    actions.innerHTML = `
      ${next === 'retry' ? `
        <button class="btn" data-action="retry">Try again</button>
        <button class="btn secondary" data-action="cancel">Back</button>` : kept ? `
        <button class="btn" data-action="rejoin">Reconnect</button>
        <button class="btn secondary" data-action="title">Back to title</button>` : `
        <button class="btn" data-action="title">Back to title</button>
        ${next === 'rejoin' ? '<button class="btn secondary" data-action="rejoin">Reconnect</button>' : ''}`}
      <button class="btn secondary" data-action="copy-diag">Copy diagnostics</button>`;
    wrap.appendChild(actions);
    return wrap;
  }
}
