(() => {
'use strict';
const cfg = window.APP_CONFIG;
const $ = id => document.getElementById(id);
const PER_PAGE = 8;
const ERRORS = [2, 5, 100, 101, 150];
const say = t => { $('msg').textContent = t; };

if (!cfg.firebase.apiKey || !cfg.firebase.databaseURL) {
  say('config.js에 Firebase 설정을 먼저 입력해 주세요. (README.md 참고)');
  return;
}

// ---- 방 코드: URL 해시에 보관 (추측하기 어려운 16자) ----
let room = (location.hash.match(/^#r=([A-Za-z0-9]{12,32})$/) || [])[1];
if (!room) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  room = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => abc[b % abc.length]).join('');
  history.replaceState(null, '', '#r=' + room);
}
window.addEventListener('hashchange', () => location.reload());

firebase.initializeApp(cfg.firebase);
const db = firebase.database();
const ref = db.ref('rooms/' + room);
const TS = firebase.database.ServerValue.TIMESTAMP;

let uid, joined = false, player, playerReady = false, loadedKey = null;
let items = {}, state = null, presence = {}, errors = {}, offset = 0;
let page = 1, followCurrent = true, lastSeek = 0;

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 저장 불가 환경 */ } }
};
$('nick').value = store.get('nick') || '';
$('volume').value = $('volumeText').value = store.get('volume') ?? 50;

const serverNow = () => Date.now() + offset;
const current = () => (state && items[state.key]) || null;
const elapsed = () => state ? Math.max(0, (serverNow() - state.at) / 1000) : 0;
const finished = it => !!it && (it.done === true || (it.dur > 0 && elapsed() >= it.dur));
const cut = (s, n) => String(s || '').slice(0, n);
const clock = s => {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props); // textContent만 사용 (XSS 방지)
  e.append(...kids.filter(Boolean));
  return e;
};

// ---- 로그인과 구독 ----
firebase.auth().signInAnonymously().catch(e => say('로그인 실패: ' + e.code));
firebase.auth().onAuthStateChanged(user => {
  if (!user || uid) return;
  uid = user.uid;
  const fail = e => say('방 정보를 읽을 수 없습니다: ' + e.code);
  db.ref('.info/serverTimeOffset').on('value', s => { offset = s.val() || 0; });
  ref.child('queue').on('value', s => { items = s.val() || {}; render(); sync(); }, fail);
  ref.child('state').on('value', s => { state = s.val(); render(); sync(); }, fail);
  ref.child('errors').on('value', s => { errors = s.val() || {}; }, fail);
  ref.child('presence').on('value', s => {
    presence = s.val() || {};
    $('listeners').textContent = `👤 ${Object.keys(presence).length}명 듣는 중`;
  }, fail);
  // 별도 입장 버튼 없이 접속과 동시에 방에 참여한다.
  joined = true;

  const conn = ref.child('presence/' + uid).push();
  db.ref('.info/connected').on('value', s => {
    if (s.val()) conn.onDisconnect().remove().then(() => conn.set(true));
  });

  // 플레이어는 자동으로 준비하지만 영상 재생은 사용자가 직접 누른다.
  window.onYouTubeIframeAPIReady = createPlayer;
  document.head.append(el('script', {
    src: 'https://www.youtube.com/iframe_api'
  }));

  $('addBtn').disabled = false;
});

function createPlayer() {
  const outer = document.createElement('iframe');

  outer.id = 'player';
  outer.width = '200';
  outer.height = '200';
  outer.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
  outer.setAttribute('allowfullscreen', '');

  outer.srcdoc = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta name="referrer" content="no-referrer">
      <style>
        html, body {
          margin: 0;
          width: 100%;
          height: 100%;
          overflow: hidden;
        }
        iframe {
          width: 100%;
          height: 100%;
          border: 0;
        }
      </style>
    </head>
    <body>
      <iframe
        src="https://www.youtube.com/embed/"
        allow="autoplay; encrypted-media; picture-in-picture"
        allowfullscreen>
      </iframe>
    </body>
    </html>
  `;

  $('player').replaceWith(outer);

  // srcdoc 내부 iframe은 YT.Player가 직접 제어할 수 없으므로
  // 기존 API 동기화 기능을 유지하려면 별도 메시지 브리지가 필요하다.
  playerReady = false;

  console.warn(
    'srcdoc 테스트 구조: 기존 YT.Player API 제어는 아직 연결되지 않았습니다.'
  );
}

function sync() {
  if (!playerReady) return;
  const it = current();
  if (!it || finished(it)) {
    if (loadedKey) { player.stopVideo(); loadedKey = null; }
    return;
  }
  if (loadedKey !== state.key) {
    loadedKey = state.key;
    lastSeek = 0;
    say('');
    // 영상을 준비만 하고 재생은 시작하지 않는다.
    player.cueVideoById({ videoId: it.vid, startSeconds: elapsed() });
  }
}

function onPlayerState(e) {
  const it = current();
  if (!it || loadedKey !== state.key) return;
  if (e.data === YT.PlayerState.PLAYING) {
    const target = elapsed();
    // 각자가 재생 버튼을 누른 시점에 공용 재생 시각으로 위치를 맞춘다.
    if (Math.abs(player.getCurrentTime() - target) > 1.5 &&
        (Date.now() - lastSeek > 1500 || lastSeek === 0)) {
      lastSeek = Date.now();
      player.seekTo(target, true);
    }
    fillFromPlayer(it);
  }
  // 곡 길이를 모르는 경우를 대비해, 추가한 사람의 재생이 끝나면 완료 처리
  if (e.data === YT.PlayerState.PLAYING) {
  // 재생 버튼을 누르면 현재 공용 플레이타임으로 이동한다.
  const target = elapsed();

  if (Math.abs(player.getCurrentTime() - target) > 1) {
    lastSeek = Date.now();
    player.seekTo(target, true);
  }

  fillFromPlayer(it);
  }
}

// API 키가 없을 때: 추가한 사람의 플레이어에서 제목/길이를 보충
function fillFromPlayer(it) {
  if (it.uid !== uid || (it.dur > 0 && it.ch)) return;
  const d = Math.round(player.getDuration() || 0), v = player.getVideoData() || {};
  const patch = {};
  if (!it.dur && d > 0) patch.dur = Math.min(d, 10800);
  if (!it.ch && v.author) { patch.ch = cut(v.author, 100); patch.title = cut(v.title, 200); }
  if (Object.keys(patch).length) ref.child('queue/' + state.key).update(patch).catch(() => {});
}

function onPlayerError(e) {
  if (e.data === 153) return say('오류 153: http(s) 주소에서 열어야 합니다. 파일을 직접 열면 재생되지 않습니다.');
  const it = current();
  if (!it || !ERRORS.includes(e.data) || loadedKey !== state.key) return;
  say(`재생 오류(${e.data}). 다음 곡으로 넘기는 중…`);
  if (it.uid === uid) finish(state.key);
  else ref.child(`errors/${state.key}/${uid}`).set(e.data).catch(() => {});
}

const finish = key => ref.child(`queue/${key}/done`).set(true).catch(() => say('처리하지 못했습니다.'));

// ---- 다음 곡으로 (보안 규칙이 같은 조건을 서버에서 다시 검사) ----
let advancing = false;
async function advance() {
  if (!joined || advancing) return;
  const n = state ? state.n + 1 : 1;
  const key = Object.keys(items).find(k => items[k].n === n);
  if (!key) return;
  let eb = null;
  if (state) {
    const cur = current();
    if (!cur) return;
    const online = !!presence[cur.uid];
    const reports = errors[state.key] || {};
    const other = Object.keys(reports).find(u => u !== uid);
    const timeUp = cur.dur > 0 && elapsed() >= cur.dur + 0.5;
    const byError = reports[uid] && (!online || other);
    if (!(cur.done || timeUp || (!cur.dur && !online) || byError)) return;
    if (byError && other) eb = other;
  }
  advancing = true;
  const next = { key, n, at: TS };
  if (eb) next.eb = eb;
  try {
    await ref.child('state').transaction(s => ((s ? s.n : 0) === n - 1 ? next : undefined), undefined, false);
  } catch { /* 다른 사람이 먼저 넘긴 경우 */ }
  advancing = false;
}

// ---- 곡 추가 ----
function videoId(text) {
  let u;
  try { u = new URL(text.trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/) || [])[1];
  }
  return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
}

const getJSON = async url => {
  const r = await fetch(url);
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
};

async function youtubeInfo(vid) {
  if (cfg.youtubeApiKey) {
    const data = await getJSON('https://www.googleapis.com/youtube/v3/videos?' + new URLSearchParams({
      part: 'snippet,contentDetails,statistics,status', id: vid, key: cfg.youtubeApiKey
    }));
    const v = data.items[0];
    if (!v) throw new Error('존재하지 않거나 비공개인 영상입니다.');
    if (!v.status.embeddable) throw new Error('외부 재생이 금지된 영상입니다.');
    if (v.snippet.liveBroadcastContent !== 'none') throw new Error('라이브/예정 방송은 추가할 수 없습니다.');
    const m = v.contentDetails.duration.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/) || [];
    const dur = (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
    if (dur > 10800) throw new Error('3시간을 넘는 영상은 추가할 수 없습니다.');
    return {
      title: cut(v.snippet.title, 200), ch: cut(v.snippet.channelTitle, 100), dur,
      pub: cut(v.snippet.publishedAt, 10), views: +v.statistics.viewCount || 0,
      likes: +v.statistics.likeCount || 0, desc: cut(v.snippet.description, 1000),
      tags: cut((v.snippet.tags || []).join(', '), 300)
    };
  }
  try {
    const o = await getJSON('https://www.youtube.com/oembed?format=json&url=' +
      encodeURIComponent('https://www.youtube.com/watch?v=' + vid));
    return { title: cut(o.title, 200), ch: cut(o.author_name, 100), dur: 0 };
  } catch {
    return { title: '', ch: '', dur: 0 }; // 재생될 때 채워짐
  }
}

// iTunes에서 앨범 정보 보충. 제목에 아티스트와 곡명이 모두 있을 때만 채택
async function albumInfo(title, ch) {
  let q = title.replace(/\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/official|music video|lyric video|lyrics?|audio|\bmv\b|가사|번역|해석/gi, ' ')
    .replace(/[()/|]/g, ' ');
  if (/[a-z]{3}/i.test(q)) q = q.replace(/[가-힣]+/g, ' ');
  q = q.replace(/\s+/g, ' ').trim();
  if (!q) return {};
  try {
    const data = await getJSON('https://itunes.apple.com/search?' +
      new URLSearchParams({ term: q, media: 'music', entity: 'song', limit: 5, country: 'KR' }));
    const norm = s => String(s).toLowerCase().replace(/\(.*?\)|[^\p{L}\p{N}]/gu, '');
    const hay = norm(title.replace(/[()]/g, ' ') + ch);
    const t = data.results.find(r => norm(r.artistName) && norm(r.trackName) &&
      hay.includes(norm(r.artistName)) && hay.includes(norm(r.trackName)));
    return t ? {
      artist: cut(t.artistName, 200), album: cut(t.collectionName, 200),
      genre: cut(t.primaryGenreName, 60), rel: cut(t.releaseDate, 10)
    } : {};
  } catch { return {}; }
}

$('addForm').onsubmit = async e => {
  e.preventDefault();
  const vid = videoId($('url').value), name = $('nick').value.trim();
  if (!vid) return say('올바른 유튜브 URL이 아닙니다.');
  if (!name) return say('닉네임을 입력해 주세요.');
  store.set('nick', name);
  $('addBtn').disabled = true;
  say('곡 정보를 가져오는 중…');
  try {
    const info = await youtubeInfo(vid);
    Object.assign(info, await albumInfo(info.title, info.ch));
    const key = ref.child('queue').push().key;
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) { // 동시에 추가하면 번호가 겹치므로 재시도
      const count = (await ref.child('meta/count').get()).val() || 0;
      try {
        await ref.update({
          meta: { count: count + 1, last: key },
          ['lastAdd/' + uid]: TS,
          ['queue/' + key]: { ...info, vid, uid, name: cut(name, 20), n: count + 1, addedAt: TS }
        });
        ok = true;
      } catch { await new Promise(r => setTimeout(r, 1200)); }
    }
    if (!ok) throw new Error('추가하지 못했습니다. 3초 뒤 다시 시도해 주세요.');
    $('url').value = '';
    say('추가했습니다. 유튜브 플레이어의 재생 버튼을 누르면 현재 플레이타임부터 재생됩니다.');
  } catch (err) {
    say(/^http /.test(err.message) ? '곡 정보를 가져오지 못했습니다. API 키 설정을 확인하세요.' : err.message);
  }
  $('addBtn').disabled = false;
};

// ---- 화면 ----
function songRow(key, it) {
  const isCurrent = state && key === state.key && !finished(it);
  const played = state && it.n <= state.n && !isCurrent;
  const info = [
    it.dur ? '⏱ ' + clock(it.dur) : '', it.pub ? '업로드 ' + it.pub : '',
    it.views ? '조회 ' + it.views.toLocaleString('ko-KR') : '',
    it.likes ? '좋아요 ' + it.likes.toLocaleString('ko-KR') : ''
  ].filter(Boolean);
  const music = [
    it.artist && '아티스트: ' + it.artist, it.album && '앨범: ' + it.album,
    it.genre && '장르: ' + it.genre, it.rel && '발매: ' + it.rel
  ].filter(Boolean);
  const more = (it.tags || it.desc) && el('details', {},
    el('summary', { textContent: '설명 · 태그' }),
    el('p', { textContent: it.tags || '' }), el('p', { textContent: it.desc || '' }));
  let btn = null;
  if (it.uid === uid && !played) {
    btn = el('button', { type: 'button', textContent: isCurrent ? '넘기기' : '삭제' });
    btn.onclick = () => finish(key);
  }
  return el('li', { className: 'song' + (isCurrent ? ' current' : '') + (played ? ' played' : '') },
    el('img', { src: `https://i.ytimg.com/vi/${encodeURIComponent(it.vid)}/mqdefault.jpg`, alt: '', loading: 'lazy' }),
    el('div', { className: 'body' },
      el('a', { href: 'https://www.youtube.com/watch?v=' + encodeURIComponent(it.vid), target: '_blank',
        rel: 'noopener noreferrer', textContent: `${it.n}. ${it.title || '(제목 불러오는 중)'}` }),
      el('div', { className: 'muted', textContent:
        `${it.ch || ''} · ${it.name} 님이 추가${isCurrent ? ' · ▶ 재생 중' : played ? ' · 지난 곡' : ''}` }),
      el('div', { className: 'tags' }, ...info.map(t => el('span', { textContent: t }))),
      music.length ? el('div', { className: 'muted', textContent: music.join(' | ') + ' (자동 검색)' }) : null,
      more),
    btn);
}

function render() {
  const curN = state ? state.n : 0;
  // 재생 전에 삭제한 곡은 숨김
  const list = Object.entries(items).filter(([, it]) => !(it.done && it.n > curN))
    .sort((a, b) => a[1].n - b[1].n);
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  if (followCurrent) {
    const i = list.findIndex(([, it]) => it.n >= curN);
    page = i < 0 ? pages : Math.floor(i / PER_PAGE) + 1;
  }
  page = Math.min(Math.max(page, 1), pages);
  $('count').textContent = `${list.length}곡`;
  const open = new Set([...$('list').querySelectorAll('details[open]')].map(d => d.dataset.key));
  $('list').replaceChildren(...list.slice((page - 1) * PER_PAGE, page * PER_PAGE).map(([k, it]) => {
    const row = songRow(k, it), d = row.querySelector('details');
    if (d) { d.dataset.key = k; d.open = open.has(k); }
    return row;
  }));
  const go = (label, to, off) => {
    const b = el('button', { type: 'button', textContent: label, disabled: off });
    b.onclick = () => { followCurrent = false; page = to; render(); };
    return b;
  };
  const follow = el('button', { type: 'button', textContent: '현재 곡 보기' });
  follow.onclick = () => { followCurrent = true; render(); };
  $('pager').replaceChildren(...(pages > 1 ? [go('‹ 이전', page - 1, page === 1),
    el('span', { textContent: `${page} / ${pages}` }), go('다음 ›', page + 1, page === pages), follow] : []));
}

let wasFinished = false;
function tick() {
  const it = current(), live = it && !finished(it);
  $('nowTitle').textContent = live ? it.title || '(제목 불러오는 중)' : '재생 중인 곡이 없습니다';
  $('nowSub').textContent = live ? `${it.ch || ''} · ${it.name} 님이 추가` : '';
  const t = live ? elapsed() : 0, d = live ? it.dur : 0;
  $('progress').value = d ? t / d : 0;
  $('time').textContent = `${clock(t)} / ${d ? clock(d) : '--:--'}`;
  $('skip').hidden = !(live && it.uid === uid);
  const f = finished(it);
  if (f !== wasFinished) { wasFinished = f; render(); sync(); }
  advance();
}
setInterval(tick, 1000);

$('skip').onclick = () => { const it = current(); if (it && it.uid === uid) finish(state.key); };
$('volume').oninput = e => {
  $('volumeText').value = e.target.value;
  store.set('volume', e.target.value);
  if (playerReady) { player.unMute(); player.setVolume(+e.target.value); }
};
$('invite').onclick = () => navigator.clipboard.writeText(location.href)
  .then(() => say('초대 링크를 복사했습니다. 링크를 아는 사람은 누구나 들어올 수 있습니다.'))
  .catch(() => say('주소창의 링크를 복사해 주세요.'));
})();
