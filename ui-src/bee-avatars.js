/**
 * Built-in Multi-Angle, Multi-Species Animated Honeybee SVG Avatars + Queen Bee Logo.
 *
 * IMPORTANT:
 * Every render call generates fresh unique `<defs>` IDs (`sb${++_beeUid}` / `qbl${++_logoUid}`)
 * so Chromium never hits the duplicate-ID `display:none` black-fill bug across hidden/visible tabs.
 * All 10 worker slots are auto-assigned silently in deterministic roster order (`index % 10`).
 */

let _beeUid = 0;
let _logoUid = 0;

export function renderQueenBeeLogo(sizePx = 24) {
  const uid = `qbl${++_logoUid}`;
  return `<svg width="${sizePx}" height="${sizePx}" viewBox="0 0 64 64" class="brand-logo-svg" role="img" aria-label="Codex Swarm">
  <defs>
    <linearGradient id="${uid}-rim" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#8052ff" />
      <stop offset="52%" stop-color="#ffb829" />
      <stop offset="100%" stop-color="#15846e" />
    </linearGradient>
    <radialGradient id="${uid}-glow" cx="50%" cy="46%" r="54%">
      <stop offset="0%" stop-color="#ffb829" stop-opacity="0.22" />
      <stop offset="55%" stop-color="#8052ff" stop-opacity="0.12" />
      <stop offset="100%" stop-color="#09080f" stop-opacity="1" />
    </radialGradient>
    <linearGradient id="${uid}-wg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.94" />
      <stop offset="55%" stop-color="#b497ff" stop-opacity="0.72" />
      <stop offset="100%" stop-color="#8052ff" stop-opacity="0.32" />
    </linearGradient>
    <linearGradient id="${uid}-bd" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#fff2a6" />
      <stop offset="52%" stop-color="#ffc133" />
      <stop offset="100%" stop-color="#c47400" />
    </linearGradient>
    <clipPath id="${uid}-clip">
      <path d="M32 28 C41.5 28, 44.5 36.5, 42 45 C40 51.5, 36 55, 32 56.5 C28 55, 24 51.5, 22 45 C19.5 36.5, 22.5 28, 32 28 Z" />
    </clipPath>
  </defs>
  <polygon points="32,3 57,17.5 57,46.5 32,61 7,46.5 7,17.5" fill="url(#${uid}-glow)" stroke="url(#${uid}-rim)" stroke-width="2.4" stroke-linejoin="round" />
  <path d="M28 29 C18.5 18.5, 9.5 22, 12.8 30.2 C15.2 35.8, 22.5 34.8, 28 32 Z" fill="url(#${uid}-wg)" stroke="#d2c2ff" stroke-width="1.2" />
  <path d="M36 29 C45.5 18.5, 54.5 22, 51.2 30.2 C48.8 35.8, 41.5 34.8, 36 32 Z" fill="url(#${uid}-wg)" stroke="#d2c2ff" stroke-width="1.2" />
  <path d="M32 28 C41.5 28, 44.5 36.5, 42 45 C40 51.5, 36 55, 32 56.5 C28 55, 24 51.5, 22 45 C19.5 36.5, 22.5 28, 32 28 Z" fill="url(#${uid}-bd)" stroke="rgba(255,255,255,0.35)" stroke-width="0.9" />
  <g clip-path="url(#${uid}-clip)">
    <path d="M18 35 Q32 39 46 35" fill="none" stroke="#1b140c" stroke-width="4.2" />
    <path d="M18 43.5 Q32 47.5 46 43.5" fill="none" stroke="#1b140c" stroke-width="4.2" />
    <path d="M21 51.5 Q32 54.2 43 51.5" fill="none" stroke="#1b140c" stroke-width="4" />
    <ellipse cx="29.5" cy="36.5" rx="3.2" ry="9" fill="#ffffff" opacity="0.2" />
  </g>
  <path d="M28.5 18 L24.5 13.5 L21.5 14.5 M35.5 18 L39.5 13.5 L42.5 14.5" fill="none" stroke="#ffe07d" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="32" cy="23.5" r="7.2" fill="#3a2d1d" stroke="#ffe07d" stroke-width="1.2" />
  <ellipse cx="28.2" cy="23.5" rx="2.1" ry="3.0" fill="#09080f" />
  <ellipse cx="35.8" cy="23.5" rx="2.1" ry="3.0" fill="#09080f" />
  <circle cx="27.8" cy="22.1" r="1.0" fill="#ffffff" />
  <circle cx="35.4" cy="22.1" r="1.0" fill="#ffffff" />
  <polygon points="24.2,17.2 26.0,9.0 30.0,13.6 32,7.0 34.0,13.6 38.0,9.0 39.8,17.2" fill="#ffd24c" stroke="#ffffff" stroke-width="1.15" stroke-linejoin="round" />
</svg>`;
}

export function buildSpeciesBeeSvg(
  {
    pose = 'side-right',
    abdTop,
    abdMid,
    abdBot,
    stripe = '#1e1710',
    tailTint = null,
    thoraxTop,
    thoraxBot,
    headColor = '#3a3028',
    headRim = '#e8c98e',
    wingTint = '#eef2ff',
    wingVein = '#c4d0ff',
    pollen = null,
    crown = false,
    pitchDeg = 0,
  },
  normStatus = '',
) {
  const uid = `sb${++_beeUid}`;
  const statusAttr = normStatus ? ` data-status="${normStatus}"` : '';
  const stoppingRing =
    normStatus === 'stopping'
      ? '<circle class="bee-stop-ring" cx="24" cy="24" r="21.5" fill="none" stroke="var(--saffron, #ffb829)" stroke-width="1.8" stroke-dasharray="5 4" opacity="0.92" />'
      : '';

  if (pose === 'front-34') {
    return `<svg viewBox="0 0 48 48" aria-hidden="true"${statusAttr}>
  <defs>
    <radialGradient id="${uid}-abd" cx="42%" cy="28%" r="72%">
      <stop offset="0%" stop-color="${abdTop}" />
      <stop offset="58%" stop-color="${abdMid}" />
      <stop offset="100%" stop-color="${abdBot}" />
    </radialGradient>
    <radialGradient id="${uid}-thx" cx="45%" cy="30%" r="68%">
      <stop offset="0%" stop-color="${thoraxTop}" />
      <stop offset="100%" stop-color="${thoraxBot}" />
    </radialGradient>
    <linearGradient id="${uid}-wg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.88" />
      <stop offset="55%" stop-color="${wingTint}" stop-opacity="0.58" />
      <stop offset="100%" stop-color="${wingTint}" stop-opacity="0.24" />
    </linearGradient>
    <clipPath id="${uid}-aclip">
      <ellipse cx="27" cy="28.5" rx="11.2" ry="9.2" />
    </clipPath>
  </defs>
  ${stoppingRing}
  <g class="bee-rig" transform="rotate(${pitchDeg} 24 24)">
    <path class="bee-w2" d="M23 19 C16.5 8, 9 8.5, 11.5 15.5 C13.2 20, 19 21, 23 20.2 Z" fill="url(#${uid}-wg)" stroke="${wingVein}" stroke-width="1" />
    <path class="bee-wf-r" d="M25.2 18.5 C32.8 7.5, 41 9, 38.2 16 C36 20.4, 29.8 21, 25.2 20.2 Z" fill="url(#${uid}-wg)" stroke="${wingVein}" stroke-width="1" />
    <ellipse cx="27" cy="28.5" rx="11.2" ry="9.2" fill="url(#${uid}-abd)" stroke="rgba(255,255,255,0.28)" stroke-width="0.8" />
    <g clip-path="url(#${uid}-aclip)">
      <path d="M17 23 Q27 26.2 38 22.2" fill="none" stroke="${stripe}" stroke-width="3.2" />
      <path d="M18 29.2 Q28 32.2 39 28.4" fill="none" stroke="${stripe}" stroke-width="3.2" />
      <path d="M21 34.8 Q29 36.8 37 34" fill="none" stroke="${stripe}" stroke-width="3" />
    </g>
    <g stroke="#b89d7a" stroke-width="1.45" stroke-linecap="round" fill="none" opacity="0.85">
      <path d="M15.5 31 L13 36.8 L15.4 38.8" />
      <path d="M22.5 33.2 L21.4 39 L24 40.2" />
      <path d="M31 34.2 L33.5 38.8 L35.8 39.5" />
    </g>
    ${pollen ? `<ellipse cx="33" cy="36.8" rx="2.7" ry="3.1" fill="${pollen}" stroke="#ffffff" stroke-width="0.5" />` : ''}
    <ellipse cx="21.5" cy="25" rx="8.2" ry="7.3" fill="url(#${uid}-thx)" stroke="rgba(255,255,255,0.26)" stroke-width="0.7" />
    <path d="M15.5 22 Q21.5 18.2 27.5 21.8" fill="none" stroke="#ffffff" stroke-width="1.6" opacity="0.38" stroke-linecap="round" />
    <ellipse cx="16.8" cy="23.6" rx="6.0" ry="5.5" fill="${headColor}" stroke="${headRim}" stroke-width="0.9" />
    <ellipse cx="13.2" cy="23.2" rx="2.3" ry="3.5" transform="rotate(-12 13.2 23.2)" fill="#100e14" stroke="rgba(255,255,255,0.35)" stroke-width="0.55" />
    <ellipse cx="20.2" cy="23.6" rx="2.4" ry="3.6" transform="rotate(10 20.2 23.6)" fill="#100e14" stroke="rgba(255,255,255,0.35)" stroke-width="0.55" />
    <ellipse cx="12.7" cy="21.6" rx="0.9" ry="1.5" fill="#ffffff" opacity="0.9" />
    <ellipse cx="19.7" cy="22.0" rx="0.95" ry="1.5" fill="#ffffff" opacity="0.9" />
    <g class="bee-ant" stroke="${abdTop}" stroke-width="1.35" stroke-linecap="round" fill="none">
      <path d="M14.6 18.6 L12.0 13.5 L8.2 14.4" />
      <path d="M18.4 18.4 L19.8 13.0 L23.8 12.8" />
    </g>
  </g>
</svg>`;
  }

  const isLeft = pose === 'side-left' || pose === 'bumble-left';
  const isBumble = pose === 'bumble-left' || pose === 'bumble-right';
  const flipTransform = isLeft ? 'translate(48 0) scale(-1 1)' : '';
  const abdRx = isBumble ? 13.0 : 12.2;
  const abdRy = isBumble ? 9.6 : 7.6;
  const thxRx = isBumble ? 8.2 : 7.0;
  const thxRy = isBumble ? 7.6 : 6.4;

  return `<svg viewBox="0 0 48 48" aria-hidden="true"${statusAttr}>
  <defs>
    <linearGradient id="${uid}-abd" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${abdTop}" />
      <stop offset="55%" stop-color="${abdMid}" />
      <stop offset="100%" stop-color="${abdBot}" />
    </linearGradient>
    <radialGradient id="${uid}-thx" cx="52%" cy="28%" r="72%">
      <stop offset="0%" stop-color="${thoraxTop}" />
      <stop offset="100%" stop-color="${thoraxBot}" />
    </radialGradient>
    <linearGradient id="${uid}-wg" x1="15%" y1="0%" x2="85%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.90" />
      <stop offset="55%" stop-color="${wingTint}" stop-opacity="0.60" />
      <stop offset="100%" stop-color="${wingTint}" stop-opacity="0.22" />
    </linearGradient>
    <clipPath id="${uid}-aclip">
      <ellipse cx="16.8" cy="27.8" rx="${abdRx}" ry="${abdRy}" transform="rotate(-10 16.8 27.8)" />
    </clipPath>
  </defs>
  ${stoppingRing}
  <g transform="${flipTransform}">
    <g class="bee-rig" transform="rotate(${pitchDeg} 24 24)">
      <g class="bee-w2">
        <path d="M27.6 20.5 C25 10.6, 16 6.8, 12 10.6 C9 13.6, 15.6 19.8, 25.8 22 Z" fill="url(#${uid}-wg)" stroke="${wingVein}" stroke-width="0.9" opacity="0.88" />
        <path d="M24.8 19.6 Q18.5 13.6 13.6 11.4" fill="none" stroke="#ffffff" stroke-width="0.65" opacity="0.65" />
      </g>
      <g stroke="#b89d7a" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" opacity="0.85">
        <path d="M32 29.2 L34.2 35 L36.8 36.2" />
        <path d="M26.8 30.8 L26.6 36.8 L29.4 38.2" />
        <path d="M21.4 32.2 L18.2 37.8 L20.6 39.6" />
      </g>
      ${pollen ? `<ellipse cx="19.2" cy="36.2" rx="2.7" ry="3.2" fill="${pollen}" stroke="#ffffff" stroke-width="0.5" />` : ''}
      <polygon points="3.6,30.2 7.4,28.0 8.0,30.8" fill="${abdTop}" opacity="0.9" />
      <ellipse cx="16.8" cy="27.8" rx="${abdRx}" ry="${abdRy}" transform="rotate(-10 16.8 27.8)" fill="url(#${uid}-abd)" stroke="rgba(255,255,255,0.32)" stroke-width="0.85" />
      <g clip-path="url(#${uid}-aclip)">
        ${tailTint ? `<ellipse cx="8.0" cy="29.4" rx="6.6" ry="7.8" fill="${tailTint}" />` : ''}
        <path d="M10.2 18.2 Q13.2 28.0 9.8 37.4" fill="none" stroke="${stripe}" stroke-width="${isBumble ? 3.9 : 3.2}" />
        <path d="M16.0 17.8 Q19.2 27.6 15.6 37.4" fill="none" stroke="${stripe}" stroke-width="${isBumble ? 4.1 : 3.3}" />
        <path d="M22.0 17.8 Q25.0 27.2 21.8 36.8" fill="none" stroke="${stripe}" stroke-width="${isBumble ? 3.8 : 3.1}" />
        <ellipse cx="17.6" cy="22.8" rx="8.4" ry="2.4" transform="rotate(-10 17.6 22.8)" fill="#ffffff" opacity="0.28" />
      </g>
      <ellipse cx="29.6" cy="24.5" rx="${thxRx}" ry="${thxRy}" fill="url(#${uid}-thx)" stroke="rgba(255,255,255,0.28)" stroke-width="0.75" />
      <path d="M25.4 19.6 Q29.8 16.8 34.4 20.4" fill="none" stroke="#ffffff" stroke-width="1.6" opacity="0.42" stroke-linecap="round" />
      <g class="bee-w1">
        <path d="M28.8 20.8 C23.2 8.8, 10.8 6.6, 8.0 11.8 C5.8 16.0, 15.4 21.8, 27.4 22.8 Z" fill="url(#${uid}-wg)" stroke="${wingVein}" stroke-width="1" />
        <path d="M26.6 20.8 Q18.0 14.2 10.2 12.6 M24.0 21.5 Q16.6 18.5 10.4 16.0" fill="none" stroke="#ffffff" stroke-width="0.65" opacity="0.7" />
      </g>
      <ellipse cx="37.4" cy="23.5" rx="5.0" ry="5.4" transform="rotate(14 37.4 23.5)" fill="${headColor}" stroke="${headRim}" stroke-width="0.9" />
      <ellipse cx="38.2" cy="22.9" rx="2.6" ry="3.7" transform="rotate(14 38.2 22.9)" fill="#100e14" stroke="rgba(255,255,255,0.38)" stroke-width="0.55" />
      <ellipse cx="38.9" cy="21.3" rx="0.95" ry="1.5" transform="rotate(14 38.9 21.3)" fill="#ffffff" opacity="0.92" />
      <g class="bee-ant" stroke="${abdTop}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d="M39.2 19.2 L42.4 13.8 L45.8 14.8" />
        <path d="M37.4 18.8 L39.8 13.2 L43.4 13.2" opacity="0.78" />
      </g>
      ${
        crown
          ? `<polygon points="32.4,17.8 33.6,12.2 36.2,15.2 38.0,11.0 39.6,15.4 42.2,13.2 41.4,18.4" fill="#ffd24c" stroke="#ffffff" stroke-width="0.8" stroke-linejoin="round" />`
          : ''
      }
    </g>
  </g>
</svg>`;
}

export const AVATAR_PRESETS = Object.freeze([
  { slot: 1, color: '#8052ff', cfg: { pose: 'side-right', pitchDeg: -4, abdTop: '#fff099', abdMid: '#ffc233', abdBot: '#c97a08', thoraxTop: '#d49635', thoraxBot: '#59380b', headColor: '#4a3822', headRim: '#ffe07d', wingTint: '#d8c7ff', wingVein: '#a884ff', pollen: '#ffd54f' } },
  { slot: 2, color: '#ffb829', cfg: { pose: 'bumble-left', pitchDeg: 3, abdTop: '#fff3ad', abdMid: '#ffc83d', abdBot: '#c77f0a', tailTint: '#ffffff', thoraxTop: '#e0a22d', thoraxBot: '#613d08', headColor: '#4f3a1c', headRim: '#ffe58f', wingTint: '#fff2cc', wingVein: '#ffd166', pollen: '#ffe066' } },
  { slot: 3, color: '#22b89a', cfg: { pose: 'side-right', pitchDeg: 4, abdTop: '#a6ffec', abdMid: '#3be3be', abdBot: '#15846e', stripe: '#092b24', thoraxTop: '#42cfa9', thoraxBot: '#115243', headColor: '#194d40', headRim: '#8cfce4', wingTint: '#d6fff5', wingVein: '#5ff2d2' } },
  { slot: 4, color: '#5cc8ff', cfg: { pose: 'front-34', pitchDeg: -3, abdTop: '#c4ecff', abdMid: '#66ccff', abdBot: '#2479b8', stripe: '#0f2036', thoraxTop: '#c29f5f', thoraxBot: '#4a3a1e', headColor: '#25394f', headRim: '#9ee0ff', wingTint: '#e0f5ff', wingVein: '#85d8ff', pollen: '#ffe07d' } },
  { slot: 5, color: '#e85dff', cfg: { pose: 'side-left', pitchDeg: -5, abdTop: '#f9c7ff', abdMid: '#e26eff', abdBot: '#7c24a6', stripe: '#220b30', thoraxTop: '#a34bc7', thoraxBot: '#3c1552', headColor: '#46205c', headRim: '#f3b3ff', wingTint: '#f6d6ff', wingVein: '#ee87ff' } },
  { slot: 6, color: '#ff785a', cfg: { pose: 'bumble-right', pitchDeg: -2, abdTop: '#ffc7b3', abdMid: '#ff7e5c', abdBot: '#b8371c', tailTint: '#ff9678', stripe: '#29120c', thoraxTop: '#8f6b5c', thoraxBot: '#382720', headColor: '#4a342c', headRim: '#ffb8a1', wingTint: '#ffe3d9', wingVein: '#ff9d85', pollen: '#ffd54f' } },
  { slot: 7, color: '#4fe3b3', cfg: { pose: 'side-left', pitchDeg: 4, abdTop: '#c7ffeb', abdMid: '#58ebb9', abdBot: '#188c67', stripe: '#0c2e22', thoraxTop: '#4fd4a4', thoraxBot: '#175741', headColor: '#1d4d3c', headRim: '#9effde', wingTint: '#e3fff5', wingVein: '#75f5c8' } },
  { slot: 8, color: '#ffd166', cfg: { pose: 'front-34', pitchDeg: 4, abdTop: '#fff5bf', abdMid: '#ffca42', abdBot: '#b56e08', thoraxTop: '#d6992e', thoraxBot: '#57390a', headColor: '#4a361a', headRim: '#ffe794', wingTint: '#ffffff', wingVein: '#f2e0b6', pollen: '#ffd54f' } },
  { slot: 9, color: '#5b8cff', cfg: { pose: 'side-right', pitchDeg: -3, abdTop: '#c2d6ff', abdMid: '#6e9bff', abdBot: '#2950b8', stripe: '#0f1c3d', thoraxTop: '#6485db', thoraxBot: '#21356e', headColor: '#253869', headRim: '#a8c2ff', wingTint: '#e0eaff', wingVein: '#8cb0ff' } },
  { slot: 10, color: '#ff6b9d', cfg: { pose: 'side-left', pitchDeg: -2, abdTop: '#ffd1e1', abdMid: '#ff7ca8', abdBot: '#b32d5b', stripe: '#2e0d19', thoraxTop: '#c9577e', thoraxBot: '#4d192b', headColor: '#542234', headRim: '#ffb8d0', wingTint: '#ffe3ed', wingVein: '#ff9bbd' } },
]);

export const COORDINATOR_BEE_CFG = Object.freeze({
  pose: 'side-right',
  pitchDeg: -2,
  abdTop: '#fff4b8',
  abdMid: '#ffc533',
  abdBot: '#b86c00',
  thoraxTop: '#dea02c',
  thoraxBot: '#593906',
  headColor: '#4d3817',
  headRim: '#ffe899',
  wingTint: '#e0d4ff',
  wingVein: '#a884ff',
  crown: true,
});

export function normalizeAvatarStatus(status) {
  if (status === 'stopping') return 'stopping';
  if (status === 'running' || status === 'launched') return 'running';
  if (status === 'completed' || status === 'waiting') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted' || status === 'cancelled') return 'interrupted';
  if (status === 'coordinator') return 'coordinator';
  return 'pending';
}

export function getWorkerAvatar(workerName, planWorkers = []) {
  if (Array.isArray(planWorkers) && planWorkers.length > 0) {
    const idx = planWorkers.findIndex((w) => w?.name === workerName);
    if (idx >= 0) return AVATAR_PRESETS[idx % AVATAR_PRESETS.length];
  }
  let hash = 0;
  const s = String(workerName || '');
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PRESETS[hash % AVATAR_PRESETS.length];
}

export function renderAvatarBadge(presetOrCfg, sizePx = 34, status = 'running', customClass = '') {
  const cfg = presetOrCfg?.cfg || presetOrCfg || AVATAR_PRESETS[0].cfg;
  const normStatus = normalizeAvatarStatus(status);
  const svg = buildSpeciesBeeSvg(cfg, normStatus);
  const stCls = customClass || `st-${normStatus}`;
  return `<span class="av-shell ${stCls}" data-status="${normStatus}" style="width:${sizePx}px;height:${sizePx}px;">${svg}</span>`;
}
