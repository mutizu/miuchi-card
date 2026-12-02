// app.js — 画面。ルールは持たない。サーバーが送ってくる「今できること（hints）」だけを見て操作させる
'use strict';

const $ = s => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** 演出の終わりを待つ。画面が描かれていない（裏に回った・画面が消えた）と終わりの知らせが来ないので、時間切れでも進む */
const done = (anim, ms) => Promise.race([anim.finished.catch(() => { }), sleep(ms + 250)]);

const LS = {
    get(k, d = null) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { } },
    del(k) { try { localStorage.removeItem(k); } catch { } },
};
let token = LS.get('miuchi.token');
if (!token) { token = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()); LS.set('miuchi.token', token); }

const S = {
    cards: {}, deck: [], problems: [], kwHelp: {}, rules: {},
    room: null, view: null,
    sel: null,          // { mode:'attack', uid, targets } | { mode:'target', kind:'play'|'tobidasu', uid, targets }
    queue: [], pumping: false,
    log: [], uidCard: {},
    resultHidden: false,
    metPrev: null, // metPrev: 前に描いたとき光っていた手札（開いた直後は光らせない）
};

// サーバーは無い。部屋の進行は link.js（ホストのブラウザ）がやる。合言葉で鍵が開くまでは何も始めない
const socket = MiuchiLink.create();

// ============================================================
// 絵
// ============================================================

const artCache = {};
function artFor(id) {
    const c = S.cards[id];
    if (c && c.image) return `url("${c.image}")`;
    if (artCache[id]) return artCache[id];
    // 写真が無いカードの仮の絵。id から色を決める
    let h = 0;
    for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) % 360;
    const bg = `hsl(${h} 32% 82%)`, fg = `hsl(${h} 25% 66%)`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 80"><rect width="60" height="80" fill="${bg}"/><circle cx="30" cy="31" r="12" fill="${fg}"/><path d="M8 80c1-17 10-27 22-27s21 10 22 27z" fill="${fg}"/></svg>`;
    return (artCache[id] = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
}

function cardName(id) { return (S.cards[id] && S.cards[id].name) || '？'; }
function nameOfUid(uid) { return cardName(S.uidCard[uid]); }

// ============================================================
// 画面の切り替え
// ============================================================

function show(id) {
    for (const s of ['lock', 'top', 'deck', 'lobby', 'game']) $('#' + s).classList.toggle('hidden', s !== id);
}

function toast(msg, ms = 1800) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add('hidden'), ms);
}

function openSheet(html, onMount) {
    S.sheetBack = null; // 外側をタップして閉じたときに戻る先（カードの詳しい画面から別のカードへ飛んだとき）
    $('#sheetBody').innerHTML = html;
    $('#sheet').classList.remove('hidden');
    if (onMount) onMount($('#sheetBody'));
}
function closeSheet() { $('#sheet').classList.add('hidden'); $('#sheetBody').innerHTML = ''; S.sheetKind = null; S.sheetBack = null; }
$('#sheet').addEventListener('click', e => {
    if (e.target.id !== 'sheet' || ['pending', 'result', 'modes'].includes(S.sheetKind)) return;
    const back = S.sheetBack;
    closeSheet();
    if (back) back();
});

// ============================================================
// トップ
// ============================================================

$('#nameInput').value = LS.get('miuchi.name', '');
const params = new URLSearchParams(location.search);
if (params.get('r')) $('#codeInput').value = params.get('r').toUpperCase();

function myName() {
    const n = $('#nameInput').value.trim();
    if (n) LS.set('miuchi.name', n);
    return n;
}
function needName() {
    const n = myName();
    if (!n) { $('#topError').textContent = '名前を入れてね'; $('#nameInput').focus(); return null; }
    $('#topError').textContent = '';
    return n;
}

$('#btnCpu').onclick = () => {
    const name = needName(); if (!name) return;
    socket.emit('create', { name, token, cpu: true, deck: usableDeck(), cpuDeck: cpuDeckChoice(), cpuLevel: LS.get('miuchi.cpuLevel', 'normal') }, res => { if (res.ok) LS.set('miuchi.room', res.code); });
};
$('#btnCreate').onclick = () => {
    const name = needName(); if (!name) return;
    socket.emit('create', { name, token, deck: usableDeck() }, res => { if (res.ok) LS.set('miuchi.room', res.code); });
};
$('#btnJoin').onclick = () => {
    const name = needName(); if (!name) return;
    const code = $('#codeInput').value.trim().toUpperCase();
    if (!code) { $('#topError').textContent = '部屋番号を入れてね'; return; }
    socket.emit('join', { code, name, token, deck: usableDeck() }, res => {
        if (!res.ok) { $('#topError').textContent = res.error; return; }
        LS.set('miuchi.room', res.code);
    });
};
$('#codeInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnJoin').click(); });
$('#btnCards').onclick = showCardList;
$('#btnRules').onclick = showRules;

$('#btnShare').onclick = async () => {
    const url = `${location.origin}${location.pathname}?r=${S.room.code}`;
    const text = `身内カードやろ。部屋番号 ${S.room.code}`;
    try {
        if (navigator.share) { await navigator.share({ title: '身内カード', text, url }); return; }
    } catch { return; }
    try { await navigator.clipboard.writeText(`${text}\n${url}`); toast('リンクをコピーした'); }
    catch { toast(url, 4000); }
};
$('#btnLobbyLeave').onclick = goTop;

function goTop() {
    socket.emit('leave');
    LS.del('miuchi.room');
    S.room = null; S.view = null; S.sel = null; S.queue = []; S.log = [];
    closeSheet();
    history.replaceState(null, '', location.pathname);
    show('top');
    maybeShowPatches();
}

// ============================================================
// 通信
// ============================================================

socket.on('connect', () => {
    const code = LS.get('miuchi.room');
    show('top');
    if (code) {
        socket.emit('join', { code, name: LS.get('miuchi.name', ''), token, deck: usableDeck() }, res => {
            if (!res.ok) { LS.del('miuchi.room'); if (!S.view) show('top'); }
        });
    }
});
socket.on('disconnect', () => { if (S.view || S.room) toast('相手との通信が途切れた。つなぎ直しています…', 3000); });
socket.on('reconnect', () => { if (S.view || S.room) toast('つながった', 1500); });

// ============================================================
// 合言葉（写真とカードは暗号化して置いてあり、合言葉で鍵を作って開く）
// ============================================================

async function unlockWith(k) {
    const data = await MiuchiCrypto.openData(k.key); // 合言葉が違えばここで例外
    S.patches = data.patches || [];
    setTimeout(maybeShowPatches, 600);
    const built = MiuchiCards.buildCards(data.csv, name => !!data.photos[name]);
    socket.init({
        key: k,
        cards: built,
        payload: {
            cards: MiuchiCards.cardsForClient(built.cards, name => data.photos[name]),
            deck: built.deck, pool: built.pool, problems: built.problems,
            keywordHelp: MiuchiCards.KEYWORD_HELP, rules: MiuchiEngine.RULES,
        },
    });
}

async function boot() {
    const saved = LS.get('miuchi.key');
    if (saved) {
        try { await unlockWith(await MiuchiCrypto.keyFromRaw(saved)); return; }
        catch { LS.del('miuchi.key'); } // 公開版を作り直して鍵が変わった
    }
    show('lock');
    $('#passInput').focus();
}
$('#btnUnlock').onclick = async () => {
    const pass = $('#passInput').value;
    if (!pass.trim()) return;
    $('#btnUnlock').disabled = true;
    $('#lockError').textContent = '';
    try {
        const k = await MiuchiCrypto.deriveKey(pass);
        await unlockWith(k);
        LS.set('miuchi.key', k.raw);
    } catch (e) {
        console.error(e);
        $('#lockError').textContent = '合言葉が違うみたい';
    } finally { $('#btnUnlock').disabled = false; }
};
$('#passInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnUnlock').click(); });
boot();

// ============================================================
// 新しい版が出たら知らせる（開きっぱなしの画面は古いカードのまま動き続けるため）
// 読み直しても、ホストは試合を保存しているし、相手は部屋番号で戻るので、試合は続きから
// ============================================================

let loadedBuild = null;
MiuchiCrypto.getMeta().then(m => { loadedBuild = m.built; }).catch(() => { });
async function checkUpdate() {
    if (!loadedBuild) return;
    try {
        const m = await (await fetch('meta.json', { cache: 'no-store' })).json();
        if (m.built && m.built !== loadedBuild) $('#updateBar').classList.remove('hidden');
    } catch { }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });
setInterval(checkUpdate, 60 * 1000);
$('#btnReload').onclick = () => location.reload();

socket.on('cards', p => {
    S.cards = p.cards; S.deck = p.deck; S.pool = p.pool || p.deck; S.problems = p.problems; S.kwHelp = p.keywordHelp; S.rules = p.rules;
    if (S.sheetKind === 'cards') showCardList();
});

socket.on('room', info => {
    const prevCode = S.room && S.room.code;
    S.room = info;
    if (!info.started) {
        if (prevCode !== info.code || !S.view) { S.view = null; S.log = []; }
        show('lobby');
        $('#lobbyCode').textContent = info.code;
        const other = info.seats[1 - info.you];
        $('#lobbyStatus').textContent = other ? `${other.name} が来た` : '相手を待っています';
        return;
    }
    renderConn();
    if (S.sheetKind === 'result') renderResult();
});

socket.on('state', msg => { S.queue.push(msg); pump(); });

async function pump() {
    if (S.pumping) return;
    S.pumping = true;
    try {
        while (S.queue.length) {
            const msg = S.queue.shift();
            const fresh = !S.view || msg.events.some(e => e.t === 'start');
            if (fresh) { S.log = []; S.resultHidden = false; closeSheet(); }
            // たまっているとき（つなぎ直し直後など）は演出を飛ばす
            const animate = !fresh && S.queue.length < 3 && !document.hidden;
            const lines = msg.events.map(e => noteEvent(e, msg.view));
            if (animate) await playEvents(msg.events, msg.view, lines);
            $('#logLine').classList.remove('now');
            S.view = msg.view;
            render();
            if (fresh && msg.events.some(e => e.t === 'start')) {
                const me = msg.view.me;
                await banner(msg.view.first === me ? 'あなたが先攻' : 'あなたは後攻（おまけ付き）', 'mine', 1100);
            }
        }
    } finally { S.pumping = false; }
}

function act(a) {
    S.sel = null;
    // 返事を待つあいだに手札に残って見えないよう、出したカードは先に隠す
    if (a.type === 'play') { const h = document.querySelector(`[data-hand="${a.uid}"]`); if (h) h.style.visibility = 'hidden'; }
    socket.emit('action', a, res => { if (!res.ok) { toast(res.error); render(); } });
    renderSelection();
}

// ============================================================
// イベント → ログと演出
// ============================================================

function who(side) { return side === S.view?.me ? 'あなた' : (S.room?.seats[side]?.name || '相手'); }

function noteEvent(e, view) {
    const me = view.me;
    if (e.unit) S.uidCard[e.unit.uid] = e.unit.id;
    if (e.uid && e.id) S.uidCard[e.uid] = e.id;
    const W = s => (s === me ? 'あなた' : (view.players[s].name));
    let line = null;
    switch (e.t) {
        case 'turn': line = { turn: true, text: `${W(e.side)}のターン` }; break;
        case 'play': {
            const c = S.cards[e.id];
            line = `${W(e.side)}が${R(e.id)}を${c && c.type === '術' ? '使った' : '出した'}${e.free ? '（タダ）' : ''}${e.enh ? '（エンハンス）' : ''}`;
            break;
        }
        case 'tobidasu': line = e.source === 'castTop' ? null : `トリガー！ ${W(e.side)}の${R(e.id)}`; break;
        case 'reveal': line = `${W(e.side)}の山札から${R(e.id)}`; break;
        case 'extraturn': line = { turn: true, text: `${W(e.side)}の追加ターン` }; break;
        case 'exile': line = `${W(e.side)}の手札から${R(e.id)}が除外された`; break;
        case 'addHand': line = `${W(e.side)}の手札に${R(e.id)}が加わった`; break;
        case 'buffHand': line = e.side === me && e.id ? `手札の${R(e.id)}が +${e.atk}/+${e.hp}` : null; break;
        case 'lose': line = S.uidCard[e.uid] ? `${R(S.uidCard[e.uid])}の${esc(e.kw)}が解けた` : null; break;
        case 'deckBuff': line = `${W(e.side)}の山札の人が +${e.atk}/+${e.hp}`; break;
        case 'draw': line = !e.search ? null : e.side === me && e.id ? `山札から${R(e.id)}を手札に加えた` : `${W(e.side)}が山札からカードを1枚手札に加えた`; break;
        case 'searchMiss': line = `山札にタイプ「${esc(e.tribe)}」のカードが無かった`; break;
        case 'upgrade': line = null; break; // ログには出さない（手札で光るだけ）
        case 'costUp': line = e.count ? `${W(e.side)}の手札${e.count}枚のコストが+${e.n}（${W(e.side)}の次のターンが終わるまで）` : `${W(e.side)}の手札が無いので何も起きなかった`; break;
        case 'costUpEnd': line = `${W(e.side)}の手札のコストが元に戻った`; break;
        case 'toShield': line = `${W(e.side)}が手札を1枚シールドに置いた（シールド${e.count}枚）`; break;
        case 'summon': line = e.release ? `${W(e.side)}の捨て札から${R(e.unit.id)}が出た` : e.revive ? `${R(e.unit.id)}が場に戻ってきた` : null; break;
        case 'attack': line = e.target === 'face'
            ? `${R(S.uidCard[e.uid])}が${W(1 - e.side)}に直接攻撃`
            : `${R(S.uidCard[e.uid])}→${R(S.uidCard[e.target])}`; break;
        case 'destroy': line = `${R(S.uidCard[e.uid])}が${e.vanish ? '消滅した' : '倒れた'}`; break;
        case 'bounce': line = `${R(S.uidCard[e.uid])}が手札に戻った`; break;
        case 'territory': line = `${W(e.side)}のシールドが1枚手札に（残り${e.left}）${e.id ? `：${R(e.id)}` : ''}`; break;
        case 'burn': line = `${W(e.side)}の手札がいっぱいで${R(e.id)}を捨てた`; break;
        case 'deckempty': line = `${W(e.side)}の山札が空。代わりにシールドから引く`; break;
        case 'end': line = resultText(e.winner, e.reason, me).title; break;
    }
    if (line) {
        S.log.push(line);
        if (S.log.length > 200) S.log.shift();
        $('#logLine').textContent = logText(line);
    }
    return line;
}

// ログの1行: カード名は印（\u0001id\u0002）で持ち、文字だけのときは「名前」、画面ではタップできるボタンにする
const R = id => `\u0001${id}\u0002`;
function logText(line) {
    const t = typeof line === 'string' ? line : `── ${line.text} ──`;
    return t.replace(/\u0001(.*?)\u0002/g, (m, id) => `「${cardName(id)}」`);
}
function logHTML(line) {
    if (typeof line !== 'string') return `<div class="turnline">── ${esc(line.text)} ──</div>`;
    return '<div>' + esc(line).replace(/\u0001(.*?)\u0002/g, (m, id) => `<button class="cardlink" data-id="${esc(id)}">「${esc(cardName(id))}」</button>`) + '</div>';
}
/** 中のカード名ボタンを押すと、そのカード（トークンも）の詳しい画面。閉じたら back に戻る */
function wireCardLinks(root, back) {
    root.querySelectorAll('.cardlink').forEach(b => b.onclick = () => { if (S.cards[b.dataset.id]) showDetail(b.dataset.id, { onClose: back }); });
}


function uidEl(uid) { return document.querySelector(`[data-uid="${uid}"]`); }
/** 対象選びのときの要素（場の人か、手札の1枚） */
function targetEl(uid) { return uidEl(uid) || document.querySelector(`#hand [data-hand="${uid}"]`); }
function sideBar(side) { return side === S.view.me ? $('#myBar') : $('#oppBar'); }

function floatAt(target, text, cls = '') {
    if (!target) return;
    const r = target.getBoundingClientRect();
    const f = el('div', 'float ' + cls, esc(text));
    document.body.appendChild(f);
    f.style.left = (r.left + r.width / 2) + 'px';
    f.style.top = (r.top + r.height / 3) + 'px';
    f.style.transform = 'translate(-50%,-50%)';
    f.animate([{ opacity: 0, transform: 'translate(-50%,-30%)' }, { opacity: 1, transform: 'translate(-50%,-60%)', offset: .25 }, { opacity: 1, transform: 'translate(-50%,-90%)', offset: .75 }, { opacity: 0, transform: 'translate(-50%,-110%)' }], { duration: 900, easing: 'ease-out' })
        .finished.catch(() => { }).then(() => f.remove());
    setTimeout(() => f.remove(), 1500);
}

async function banner(text, cls = '', ms = 750) {
    const b = $('#banner');
    b.textContent = text; b.className = 'banner ' + cls;
    await done(b.animate([{ opacity: 0 }, { opacity: 1, offset: .15 }, { opacity: 1, offset: .85 }, { opacity: 0 }], { duration: ms }), ms);
    b.className = 'banner hidden';
}

async function popupCard(id, cap, ms = 1000) {
    const p = $('#popup');
    p.innerHTML = '';
    p.appendChild(cardFace(id, { big: true }));
    if (cap) p.appendChild(el('div', 'cap', esc(cap)));
    p.classList.remove('hidden');
    await done(p.animate([{ opacity: 0, transform: 'scale(.85)' }, { opacity: 1, transform: 'scale(1)', offset: .15 }, { opacity: 1, offset: .85 }, { opacity: 0 }], { duration: ms, easing: 'ease-out' }), ms);
    p.classList.add('hidden');
}

async function playEvents(events, view, lines = []) {
    const me = view.me;
    for (let i = 0; i < events.length; i++) {
        const e = events[i];
        // 今の演出が何なのかを真ん中の段に出す（相手の手は少し長めに見せる）
        if (lines[i]) {
            const ll = $('#logLine');
            ll.textContent = logText(lines[i]);
            ll.classList.add('now');
            ll.classList.toggle('opp', e.side != null && e.side !== me);
        }
        switch (e.t) {
            case 'turn':
                await banner(e.side === me ? 'あなたのターン' : `${view.players[e.side].name}のターン`, e.side === me ? 'mine' : '');
                break;
            case 'play':
                if (e.side !== me) await popupCard(e.id, `${view.players[e.side].name}が${S.cards[e.id]?.type === '術' ? '使った' : '出した'}${e.enh ? '（エンハンス！）' : ''}`, 1100);
                else if (S.cards[e.id]?.type === '術') await popupCard(e.id, e.enh ? 'エンハンス！' : null, 650);
                break;
            case 'tobidasu':
                if (e.source !== 'castTop') await banner('トリガー！', 'tobi', 650);
                break;
            case 'reveal':
                await popupCard(e.id, `${e.side === me ? 'あなた' : view.players[e.side].name}の山札から`, 1100);
                break;
            case 'extraturn':
                await banner('追加ターン！', 'tobi', 800);
                break;
            case 'effect':
                if (e.name) {
                    floatAt(uidEl(e.uid) || $('#mid'), `【${e.name}】`, 'name');
                    await sleep(380);
                }
                break;
            case 'attack': {
                const a = uidEl(e.uid);
                const t = e.target === 'face' ? sideBar(1 - e.side) : uidEl(e.target);
                if (!a || !t) break;
                const ra = a.getBoundingClientRect(), rt = t.getBoundingClientRect();
                const dx = (rt.left + rt.width / 2) - (ra.left + ra.width / 2);
                const dy = (rt.top + rt.height / 2) - (ra.top + ra.height / 2);
                a.style.zIndex = 20;
                await done(a.animate([{ transform: 'translate(0,0)' }, { transform: `translate(${dx * .75}px,${dy * .75}px) scale(1.06)`, offset: .45 }, { transform: 'translate(0,0)' }], { duration: 380, easing: 'ease-in-out' }), 380);
                a.style.zIndex = '';
                if (e.target === 'face') t.animate([{ background: '#fbdcdc' }, { background: '' }], { duration: 450 });
                break;
            }
            case 'damage': {
                const t = uidEl(e.uid);
                floatAt(t, `-${e.n}`);
                if (t) {
                    const hp = t.querySelector('.badge.hp');
                    if (hp) { hp.textContent = Math.max(0, e.hp); hp.classList.add('hurt'); }
                    t.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }], { duration: 220 });
                }
                await sleep(170);
                break;
            }
            case 'heal': floatAt(uidEl(e.uid), `+${e.n}`, 'heal'); await sleep(150); break;
            case 'buff': floatAt(uidEl(e.uid), `${e.da >= 0 ? '+' : ''}${e.da}/${e.dh >= 0 ? '+' : ''}${e.dh}`, 'heal'); await sleep(150); break;
            case 'grant': floatAt(uidEl(e.uid), e.kw, 'name'); await sleep(150); break;
            case 'lose': floatAt(uidEl(e.uid), `${e.kw}が解けた`, 'name'); await sleep(150); break;
            case 'deckBuff': toast(`${e.side === me ? 'あなた' : '相手'}の山札の人が +${e.atk}/+${e.hp}（合計 +${e.total.atk}/+${e.total.hp}）`); await sleep(300); break;
            case 'buffHand': if (e.side === me && e.uid) { floatAt(document.querySelector(`#hand [data-hand="${e.uid}"]`), `+${e.atk}/+${e.hp}`, 'name'); await sleep(200); } break;
            case 'stun': floatAt(uidEl(e.uid), '攻撃不能', 'name'); await sleep(150); break;
            case 'costUp': if (e.count) { floatAt(sideBar(e.side), `手札コスト+${e.n}`, 'name'); await sleep(300); } break;
            case 'destroy':
            case 'bounce': {
                const t = uidEl(e.uid);
                if (t) await done(t.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: e.t === 'destroy' ? 'scale(.6) rotate(-8deg)' : 'translateY(30px)' }], { duration: 320, fill: 'forwards' }), 320);
                break;
            }
            case 'territory': {
                const bar = sideBar(e.side);
                const pips = bar.querySelector('.pips');
                const last = pips && pips.lastElementChild;
                if (last) await done(last.animate([{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(2.2)', opacity: 0 }], { duration: 380, fill: 'forwards' }), 380);
                if (e.side === me && e.id) toast(`シールドから「${cardName(e.id)}」が手札に`);
                break;
            }
            case 'burn': toast(`手札がいっぱいで「${cardName(e.id)}」を捨てた`); break;
            case 'exile': toast(e.side === me ? `手札の「${cardName(e.id)}」が除外された` : `相手の手札の「${cardName(e.id)}」を除外した`); await sleep(300); break;
            case 'upgrade': break; // 演出は描き直したあと手札の上で（シャン）
            case 'addHand': toast(e.side === me ? `「${cardName(e.id)}」が手札に加わった` : `相手の手札に「${cardName(e.id)}」が加わった`); await sleep(400); break;
            case 'draw': if (e.search) { toast(e.side === me && e.id ? `山札から「${cardName(e.id)}」を手札に加えた` : '相手が山札からカードを1枚手札に加えた'); await sleep(400); } break;
            case 'searchMiss': toast(`山札にタイプ「${e.tribe}」のカードが無かった`); await sleep(400); break;
            case 'toShield': toast(e.side === me ? 'シールドが1枚増えた' : '相手のシールドが1枚増えた'); await sleep(300); break;
        }
    }
}

// ============================================================
// 描画
// ============================================================

function fitSizes() {
    const w = Math.min(window.innerWidth, 520);
    // 場は最大5体。隣との隙間を広めにとって（威圧の炎やバッジが重ならないよう）、5体並んでも収まる幅にする
    // 両端は、はみ出すバッジ・炎のぶん 14px ずつあける
    const gap = w < 360 ? 9 : w < 420 ? 12 : 16;
    document.documentElement.style.setProperty('--fgap', gap + 'px');
    const cw = Math.floor(Math.min(96, (w - 28 - gap * 4) / 5));
    // 縦が短い端末では高さからも制限する
    const hLimit = Math.floor((window.innerHeight - 44 * 2 - 34 - 140 - 40) / 2 * 3 / 4);
    document.documentElement.style.setProperty('--cw', Math.max(48, Math.min(cw, hLimit)) + 'px');
}
window.addEventListener('resize', () => { fitSizes(); if (S.view) render(); });
fitSizes();

/** カードの顔。unit を渡すと場の状態（ダメージ・上乗せ）で数字を出す */
// 守護の盾（銀と青。内側に細い縁）
const SHIELD_SVG = `<svg viewBox="0 0 24 26" aria-hidden="true"><defs><linearGradient id="shg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c9d6ea"/><stop offset=".55" stop-color="#7f97bb"/><stop offset="1" stop-color="#55698d"/></linearGradient></defs>`
    + `<path d="M12 1.2 L22.3 4.8 V12.2 C22.3 18.4 17.6 22.8 12 24.8 C6.4 22.8 1.7 18.4 1.7 12.2 V4.8 Z" fill="url(#shg)" stroke="#fff" stroke-width="1.6"/>`
    + `<path d="M12 4.4 L19.2 6.9 V12.3 C19.2 16.7 16 19.9 12 21.5 C8 19.9 4.8 16.7 4.8 12.3 V6.9 Z" fill="none" stroke="rgba(255,255,255,.75)" stroke-width="1"/></svg>`;

function cardFace(id, { unit = null, cost = false, big = false, extraKw = [], costUp = 0, buff = null } = {}) {
    const c = S.cards[id] || { name: '？', type: '人', atk: 0, hp: 0, keywords: [] };
    const e = el('div', unit ? 'unit' : 'card');
    const art = el('div', 'art'); art.style.backgroundImage = artFor(id);
    e.appendChild(art);
    const strip = el('div', 'nmstrip', esc(c.name));
    // 長い名前は字を小さくして、なるべく全部見せる
    const len = [...c.name].length;
    if (!big && len >= 7) strip.style.fontSize = '8px';
    else if (!big && len >= 5) strip.style.fontSize = '9px';
    e.appendChild(strip);
    if (cost || big || !unit) e.appendChild(el('div', 'badge cost' + (costUp ? ' taxed' : ''), Math.max(0, c.cost + costUp)));
    if (c.type === '人') {
        // 手札で育った札（buff）は、その分を足して緑で見せる
        const atk = unit ? unit.atk : c.atk + (buff ? buff.atk : 0);
        const hp = unit ? unit.hp - unit.dmg : c.hp + (buff ? buff.hp : 0);
        const a = el('div', 'badge atk' + (atk > c.atk ? ' up' : ''), atk);
        const h = el('div', 'badge hp' + (unit && unit.dmg > 0 ? ' hurt' : '') + ((unit ? unit.hp : hp) > c.hp ? ' up' : ''), hp);
        e.append(a, h);
        const kws = unit ? [...unit.kw, ...(unit.stun ? ['攻撃不能'] : []), ...(unit.noLW ? ['ラストワード無し'] : []), ...(unit.clone ? ['分身'] : [])] : [...new Set([...c.keywords, ...extraKw])];
        // 守護は文字の札でなく、上に盾のマークを出す（シャドバのように一目でわかるように）。場では文字の札は出さない
        const guard = kws.includes('守護');
        const tagKws = unit && guard ? kws.filter(k => k !== '守護') : kws;
        if (tagKws.length) {
            const tags = el('div', 'kwtags');
            for (const k of tagKws) tags.appendChild(el('span', '', esc(k)));
            e.appendChild(tags);
        }
        // 潜伏の人は、場では透けて見える
        if (unit && kws.includes('潜伏')) e.classList.add('stealth');
        if (guard) {
            e.classList.add('guard');
            e.appendChild(el('div', 'shieldmark', SHIELD_SVG));
        }
        // 威圧持ちは、場（と大きく見せるとき）にメラメラ燃える縁をつける（カードの後ろに敷くので、攻撃できる枠の色は上に見える）
        if ((unit || big) && kws.includes('威圧')) {
            e.classList.add('ikatsu');
            e.prepend(el('div', 'aura-flame'), el('div', 'aura-glow'));
        }
    } else {
        e.appendChild(el('div', 'spellmark', '術'));
    }
    return e;
}

function renderPips(box, n) {
    box.innerHTML = '';
    for (let i = 0; i < n; i++) box.appendChild(el('i'));
}

function renderConn() {
    if (!S.room || !S.view) return;
    const opp = S.room.seats[1 - S.view.me];
    $('#oppConn').textContent = opp && !opp.connected ? '（接続待ち）' : '';
}

function render() {
    const v = S.view;
    if (!v) return;
    show('game');
    const me = v.me, op = 1 - me;
    const P = v.players[me], O = v.players[op];
    for (const u of [...P.field, ...O.field]) S.uidCard[u.uid] = u.id;
    for (const c of P.hand) S.uidCard[c.uid] = c.id;

    $('#oppName').textContent = O.name;
    $('#oppTerr').textContent = O.territory; renderPips($('#oppTerrPips'), O.territory);
    $('#oppHand').textContent = O.hand;
    // 山札の人が育っていたら（「自分の山札の人全てを+1/+1」）、枚数の横に出す
    const deckText = (el2, pl) => { el2.innerHTML = `${pl.deck}${pl.deckBuff ? `<small class="dbuff">+${pl.deckBuff.atk}/+${pl.deckBuff.hp}</small>` : ''}`; };
    deckText($('#oppDeck'), O);
    $('#oppMana').textContent = `${O.mana}/${O.maxMana}`;
    $('#myTerr').textContent = P.territory; renderPips($('#myTerrPips'), P.territory);
    deckText($('#myDeck'), P);
    $('#myMana').textContent = `${P.mana}/${P.maxMana}`;
    // 「手札のコスト+N」がかかっているあいだの印
    for (const [sel, X] of [['#oppCostUp', O], ['#myCostUp', P]]) { $(sel).textContent = `コスト+${X.costUp || 0}`; $(sel).classList.toggle('hidden', !X.costUp); }
    $('#oppBar').classList.toggle('turn', v.active === op && v.winner === null);
    $('#myBar').classList.toggle('turn', v.active === me && v.winner === null);
    renderConn();

    // 場
    const myTurn = !!v.hints;
    for (const [box, side] of [[$('#oppField'), op], [$('#myField'), me]]) {
        box.innerHTML = '';
        for (const u of v.players[side].field) {
            const e = cardFace(u.id, { unit: u });
            e.dataset.uid = u.uid;
            if (u.kw.includes('守護')) e.classList.add('guard');
            if (u.sick && side === me) e.classList.add('sick');
            // 緑＝相手に直接攻撃できる、黄＝人にだけ攻撃できる、なし＝攻撃できない（相手の人は「相手の次のターンに」）
            if (u.can === 'face') e.classList.add('can-face');
            else if (u.can === 'unit') e.classList.add('can-unit');
            e.onclick = () => onUnitTap(u, side);
            box.appendChild(e);
        }
    }

    // 手札
    const hand = $('#hand'); hand.innerHTML = '';
    if (!P.hand.length) hand.appendChild(el('div', 'empty', '手札なし'));
    // 5枚までは1段、6枚からは2段。重ねると名前が読めなくなるので重ねない
    const avail = Math.min(window.innerWidth, 520) - 20;
    const perRow = P.hand.length <= 5 ? Math.max(P.hand.length, 1) : Math.ceil(P.hand.length / 2);
    const hw = Math.floor(Math.min(78, (avail - 6 * (perRow - 1)) / perRow));
    hand.style.setProperty('--hw', hw + 'px');
    hand.style.maxWidth = '';
    const metNow = new Set();
    P.hand.forEach((c, i) => {
        const e = cardFace(c.id, { cost: true, extraKw: c.kw || [], costUp: c.cu || 0, buff: c.ba || c.bh ? { atk: c.ba || 0, hp: c.bh || 0 } : null });
        e.dataset.hand = c.uid;
        // エンハンスできる手札: コストの丸をエンハンスで払う数にして、札を出す
        if (myTurn && c.enh) {
            const b = e.querySelector('.badge.cost');
            if (b) { b.textContent = c.enh; b.classList.add('enh'); }
            e.appendChild(el('div', 'xtag enhtag', 'エンハンス'));
        }
        if (P.hand.length > 5 && i === perRow) hand.appendChild(el('div', 'break'));
        if (myTurn && c.uid in v.hints.play) e.classList.add('playable');
        if (!S.cards[c.id]?.inDeck) e.classList.add('bonus');
        // 効果に X の入ったカードは、今使ったときの X を札に出す（このカード自身も数える）
        const xv = myTurn ? xNow(c.id) : null;
        if (xv != null) e.appendChild(el('div', 'xtag', `X=${xv}`));
        // 条件で別のカードに変わるカードは、あと何体かを出す（例: 7/10）
        const up = S.cards[c.id]?.upgrade;
        if (up) e.appendChild(el('div', 'xtag', `${Math.min(P.entered || 0, up.n)}/${up.n}`));
        // 条件を満たしている手札は黄色く光る（変わったカード、「Xが N 以上なら」を満たしたカード）
        // エンハンスできる札は、条件の黄色とは別に、オレンジでじわじわ脈打つ光にする
        if (conditionMet(c)) { e.classList.add(myTurn && c.enh ? 'enhready' : 'met'); metNow.add(c.uid); }
        e.onclick = () => onHandTap(c);
        hand.appendChild(e);
    });
    // 今まで光っていなかった札が光り始めたら、その札が「シャン」と光る
    for (const uid of S.metPrev ? metNow : []) {
        if (S.metPrev.has(uid)) continue;
        const e = hand.querySelector(`[data-hand="${uid}"]`);
        if (e) { e.classList.add('shine'); setTimeout(() => e.classList.remove('shine'), 1100); }
    }
    S.metPrev = metNow;

    // ターン終了
    const btn = $('#btnEnd');
    btn.disabled = !myTurn;
    btn.textContent = myTurn ? 'ターン終了' : '相手の番';
    const nothingLeft = myTurn && !Object.keys(v.hints.play).length && !Object.keys(v.hints.attack).length;
    btn.classList.toggle('go', nothingLeft);

    // 選択中の状態が今も有効か
    if (S.sel) {
        if (S.sel.mode === 'attack' && !(myTurn && v.hints.attack[S.sel.uid])) S.sel = null;
        if (S.sel && S.sel.mode === 'target' && S.sel.kind === 'play' && !(myTurn && S.sel.uid in v.hints.play)) S.sel = null;
        if (S.sel && S.sel.kind === 'tobidasu' && !(v.pending && v.pending.type === 'tobidasu')) S.sel = null;
    }
    renderSelection();

    // 割り込み・決着
    if (v.winner !== null) {
        btn.disabled = false;
        btn.textContent = '結果';
        if (!S.resultHidden) renderResult();
        return;
    }
    if (S.sheetKind === 'result') closeSheet();
    if (v.pending && v.pending.type === 'tobidasu') {
        if (!S.sel && !S.peek && S.sheetKind !== 'pending' && S.sheetKind !== 'modes') showPending();
    } else {
        S.peek = false;
        if (S.sheetKind === 'pending') closeSheet();
    }
}

function renderSelection() {
    const v = S.view;
    document.querySelectorAll('.selected,.targetable').forEach(e => e.classList.remove('selected', 'targetable', 'mine'));
    const hint = $('#hint');
    hint.className = 'hint';
    hint.innerHTML = '';
    if (!v) return;
    if (!S.sel) {
        if (v.winner === null && v.pending && v.pending.type === 'wait') {
            hint.className = 'hint on';
            hint.textContent = '相手が選んでいます…';
        }
        // トリガーの途中で「盤面を見る」を押した: 選ぶ画面は閉じて、ここから戻れるようにする
        if (v.winner === null && v.pending && v.pending.type === 'tobidasu' && S.peek) {
            hint.className = 'hint on';
            const c = S.cards[v.pending.id];
            hint.appendChild(el('span', '', `${v.pending.source === 'castTop' ? '山札から' : 'トリガー'}「${esc(c.name)}」<small>盤面を見ています</small>`));
            const back = el('button', 'btn primary', '選ぶ');
            back.onclick = () => { S.peek = false; renderSelection(); showPending(); };
            hint.appendChild(back);
        }
        return;
    }
    hint.className = 'hint on';
    const cancel = el('button', 'btn', 'やめる');
    cancel.onclick = () => { const back = S.sel && S.sel.kind === 'tobidasu'; S.sel = null; renderSelection(); if (back) showPending(); };
    if (S.sel.mode === 'attack') {
        uidEl(S.sel.uid)?.classList.add('selected');
        let face = false;
        for (const t of S.sel.targets) {
            if (t === 'face') { face = true; $('#oppBar').classList.add('targetable'); }
            else uidEl(t)?.classList.add('targetable');
        }
        hint.appendChild(el('span', '', face ? 'どこを攻撃する？<small>上の欄をタップで直接攻撃</small>' : 'どこを攻撃する？'));
        const info = el('button', 'btn', 'くわしく');
        const uid = S.sel.uid;
        info.onclick = () => { const u = findUnitInView(uid); if (u) showDetail(u.id, { unit: u }); };
        hint.append(info, cancel);
    } else {
        for (const t of S.sel.targets) {
            const e = targetEl(t);
            if (!e) continue;
            e.classList.add('targetable');
            if (e.parentElement.id === 'myField' || e.parentElement.id === 'hand') e.classList.add('mine');
            if (S.sel.picked && S.sel.picked.includes(t)) e.classList.add('selected');
        }
        const c = S.cards[S.sel.cardId];
        const phrase = c.modes && S.sel.choice != null ? c.modes[S.sel.choice].target : c.target;
        const more = S.sel.need > 1 ? `（${S.sel.picked.length}/${S.sel.need}）` : '';
        hint.appendChild(el('span', '', `「${esc(c.name)}」の対象${more}<small>${esc(phrase || '')}を選ぶ</small>`));
        hint.appendChild(cancel);
    }
}

/** 対象選びを始める。2体以上選ぶカードは need と picked を持つ（候補が足りなければいるだけ） */
function targetSel(kind, uid, cardId, targets, choice) {
    const c = S.cards[cardId];
    const count = c.modes && choice != null ? c.modes[choice].targetCount : c.targetCount;
    return { mode: 'target', kind, uid, cardId, targets, choice, need: Math.min(count || 1, targets.length), picked: [] };
}

function findUnitInView(uid) {
    for (const p of S.view.players) { const u = p.field.find(x => x.uid === uid); if (u) return u; }
    return null;
}

// ============================================================
// 操作
// ============================================================

function onHandTap(c) {
    if (S.pumping) return;
    const v = S.view;
    if (S.sel && S.sel.mode === 'target' && S.sel.targets.includes(c.uid)) {
        const extra = S.sel.choice == null ? {} : { choice: S.sel.choice };
        if (S.sel.kind === 'play') return act({ type: 'play', uid: S.sel.uid, target: c.uid, ...extra });
        return act({ type: 'tobidasu', play: true, target: c.uid, ...extra });
    }
    if (S.sel && S.sel.mode === 'target') { S.sel = null; renderSelection(); }
    const playable = v.hints && c.uid in v.hints.play;
    let why = null;
    if (!playable) {
        const d = S.cards[c.id];
        const P = v.players[v.me];
        if (v.winner !== null) why = null;
        else if (!v.hints) why = '自分のターンに出せる';
        else if (d.cost + (c.cu || 0) > P.mana) why = `マナが足りない（あと${d.cost + (c.cu || 0) - P.mana}）${c.cu ? `。今はコスト+${c.cu}で${d.cost + c.cu}` : ''}`;
        else if (d.type === '人' && P.field.length >= (S.rules.fieldMax || 5)) why = '場がいっぱい';
        else why = '対象がいないので使えない';
    }
    showDetail(c.id, {
        buff: c.ba || c.bh ? { atk: c.ba || 0, hp: c.bh || 0 } : null,
        extraKw: c.kw || [],
        costUp: c.cu || 0,
        why,
        action: playable ? {
            label: c.enh ? `エンハンスで${S.cards[c.id].type === '術' ? '使う' : '出す'}（${c.enh}コスト）` : S.cards[c.id].type === '術' ? '使う' : '出す',
            run: () => {
                closeSheet();
                const t = v.hints.play[c.uid];
                const go = (targets, choice) => {
                    const extra = choice == null ? {} : { choice };
                    if (targets && targets.length) { S.sel = targetSel('play', c.uid, c.id, targets, choice); renderSelection(); }
                    else act({ type: 'play', uid: c.uid, ...extra });
                };
                if (t && t.modes) showModes(c.id, t.modes, i => go(t.modes[i].targets, i));
                else go(t, null);
            },
        } : null,
    });
}

function onUnitTap(u, side) {
    if (S.pumping) return;
    const v = S.view;
    if (S.sel) {
        if (S.sel.targets.includes(u.uid)) {
            if (S.sel.mode === 'attack') return act({ type: 'attack', uid: S.sel.uid, target: u.uid });
            const extra = S.sel.choice == null ? {} : { choice: S.sel.choice };
            if (S.sel.need > 1) {
                const i = S.sel.picked.indexOf(u.uid);
                if (i >= 0) S.sel.picked.splice(i, 1); else S.sel.picked.push(u.uid);
                if (S.sel.picked.length < S.sel.need) { renderSelection(); return; }
                const target = S.sel.picked.slice();
                if (S.sel.kind === 'play') return act({ type: 'play', uid: S.sel.uid, target, ...extra });
                return act({ type: 'tobidasu', play: true, target, ...extra });
            }
            if (S.sel.kind === 'play') return act({ type: 'play', uid: S.sel.uid, target: u.uid, ...extra });
            if (S.sel.kind === 'tobidasu') return act({ type: 'tobidasu', play: true, target: u.uid, ...extra });
        }
        if (S.sel.mode === 'attack' && S.sel.uid === u.uid) { S.sel = null; renderSelection(); return; }
        if (S.sel.mode === 'attack' && side === v.me && v.hints?.attack[u.uid]) {
            S.sel = { mode: 'attack', uid: u.uid, targets: v.hints.attack[u.uid] }; renderSelection(); return;
        }
        if (S.sel.mode === 'target') return; // 対象選び中は他を触っても何もしない
        S.sel = null; renderSelection();
    }
    if (side === v.me && v.hints && v.hints.attack[u.uid]) {
        S.sel = { mode: 'attack', uid: u.uid, targets: v.hints.attack[u.uid] };
        renderSelection();
        return;
    }
    let why = null;
    if (side === v.me && v.hints && v.winner === null) {
        if (u.kw.includes('攻撃できない')) why = 'この人は攻撃できない';
        else if (u.stun) why = '攻撃不能（次の自分のターンが終わるまで）';
        else if (u.atk <= 0) why = '攻撃力0なので攻撃できない';
        else if (u.sick) why = '出したターンは攻撃できない';
        else why = 'このターンはもう攻撃した';
    }
    showDetail(u.id, { unit: u, why });
}

$('#oppBar').addEventListener('click', e => {
    if (e.target.closest('#btnMenu')) return;
    if (S.sel && S.sel.mode === 'attack' && S.sel.targets.includes('face')) act({ type: 'attack', uid: S.sel.uid, target: 'face' });
});
$('#btnEnd').onclick = () => {
    if (S.view && S.view.winner !== null) { S.resultHidden = false; renderResult(); return; }
    if (!S.pumping && S.view?.hints) act({ type: 'end' });
};
$('#logLine').onclick = showLog;
$('#btnMenu').onclick = () => {
    S.sheetKind = 'menu';
    openSheet(`<h2>メニュー</h2>
      <button class="btn" data-a="log">ログ</button>
      <button class="btn" data-a="cards">カード一覧</button>
      <button class="btn" data-a="rules">ルール</button>
      <button class="btn" data-a="give">降参する</button>
      <button class="btn ghost" data-a="close">閉じる</button>`, b => {
        b.onclick = e => {
            const a = e.target.dataset.a;
            if (a === 'log') showLog();
            if (a === 'cards') showCardList();
            if (a === 'rules') showRules();
            if (a === 'close') closeSheet();
            if (a === 'give') {
                if (S.view?.winner !== null) return closeSheet();
                if (confirm('降参する？')) { closeSheet(); act({ type: 'surrender' }); }
            }
        };
    });
};

// ============================================================
// 重ね表示の中身
// ============================================================

function effectsHTML(c) {
    const parts = c.effects.map(e => `<div>${e.name ? `<b>【${esc(e.name)}】</b>` : ''}${fxText(e.text, c.id).replace(/\n/g, '<br>')}${nowNote(c, e.text)}</div>`);
    return parts.join('');
}
/** 試合中なら、X の決まりの文と「〜ならこれは〇〇になる」の文の後ろに今の値を添える（文の中だけで見せる） */
function nowNote(c, text) {
    const v = S.view;
    if (!v || v.winner !== null || $('#game').classList.contains('hidden')) return '';
    if (c.xDef && text === c.xDef.text) { const x = xNow(c.id); return x == null ? '' : `<span class="now">（今 X=${x}）</span>`; }
    if (c.upgrade && text === c.upgrade.text) return `<span class="now">（今 ${Math.min(v.players[v.me].entered || 0, c.upgrade.n)}/${c.upgrade.n}体）</span>`;
    return '';
}
/** 効果の文。「名前」がカードの名前なら、押すとそのカードを見られるボタンにする（そのカード自身はしない） */
function fxText(text, selfId) {
    const byName = {};
    for (const x of Object.values(S.cards)) if (!(x.name in byName)) byName[x.name] = x.id;
    return text.split(/(「[^」]+」)/).map(part => {
        const m = part.match(/^「([^」]+)」$/);
        const id = m && byName[m[1]];
        return id && id !== selfId ? `<button class="cardlink" data-id="${esc(id)}">${esc(part)}</button>` : esc(part);
    }).join('');
}

/** X の入ったカードに、X の意味と今の値を添える */
/** 手札のカードが条件を満たしているか（変わったカード、または「Xが N 以上なら」の一番小さい N に届いた） */
function conditionMet(c) {
    if (c.up || c.enh) return true;
    const mins = S.cards[c.id]?.xMins;
    if (!mins || !mins.length) return false;
    const x = xNow(c.id);
    return x != null && x >= Math.min(...mins);
}

/** 今そのカードを使ったときの X。X を使わないカードは null */
function xNow(id) {
    const c = S.cards[id], v = S.view;
    if (!c || !v || !c.effects.some(e => /X/.test(e.text))) return null;
    if (c.xDef && c.xDef.kind === 'played') {
        // この試合で自分の場に出たタイプ〇〇の人の数（効果で出た写しも。このカードがその人なら、出たところで数える）
        const n = (v.players[v.me].fieldLog || []).filter(h => (S.cards[h]?.tribes || []).includes(c.xDef.match)).length;
        return n + (c.type === '人' && (c.tribes || []).includes(c.xDef.match) ? 1 : 0);
    }
    if (c.xDef && c.xDef.kind === 'field') return v.players.reduce((n, p) => n + p.field.length, 0); // 今両方の場にいる人の数
    if (c.xDef && c.xDef.kind === 'chosenHp') return null; // 選ぶ人で変わるので、先には出さない
    return (v.players[v.me].played || 0) + 1;
}
// 効果の文に出てくる言葉の説明（キーワードではないもの）
const TERM_HELP = [
    ['リリース', '（リリース2なら）自分の捨て札から、コストが2以下の人を1体場に出す。コストの大きい人から選ばれる（同じならランダム）。出しても登場時は起きない'],
    ['リアニメイト', 'リリースと同じ。（リアニメイト5なら）自分の捨て札から、コストが5以下の人を1体場に出す。コストの大きい人から選ばれる（同じならランダム）。出しても登場時は起きない'],
    ['ラストワード', 'この人が倒れたときに起きる'],
    ['エンハンス', 'エンハンスNなら、マナがN以上あるときはNコストで出て、追加の効果や強くなった効果が働く。エンハンスするかどうかは選べない。エンハンスできる手札はオレンジに光って、コストの丸がNになる'],
    ['手札で働く', '手札にある間だけ働く効果。場に出したら、育ったぶんの攻撃・体力のまま出る'],
    ['除外', '捨て札にも行かずに、その試合から消える（消えたカードは両方に見える）'],
    ['消滅', '場から消える。ラストワードは起きず、捨て札にも行かない（除外に入る）'],
    ['それ', '「それに」「それは」の「それ」は、直前に場に出した人・手札に加えたカード'],
    ['削る', '相手のシールドを削ると、そのカードは相手の手札に入る（トリガーも起きる）'],
];
function termsIn(c) {
    const all = c.effects.map(e => e.text).join('\n');
    return TERM_HELP.filter(([t]) => (t === 'それ' ? /それ[にはを]/.test(all) : all.includes(t)))
        .map(([t, h]) => (t === 'それ' && /自分の(?:他の)?(?:人|フォロワー)が(?:場に)?出(?:た|る)(?:とき|時|たび)/.test(all) ? [t, h + '。「自分の他の人が場に出たとき」では、出てきた人'] : [t, h]));
}

function kwHelpHTML(kws, terms = []) {
    if (!kws.length && !terms.length) return '';
    return `<div class="kwhelp">${kws.map(k => `<div><b>${esc(k)}</b>${esc(S.kwHelp[k] || '')}</div>`).join('')}${terms.map(([t, h]) => `<div><b>${esc(t)}</b>${esc(h)}</div>`).join('')}</div>`;
}

function showDetail(id, { unit = null, action = null, why = null, onClose = null, extraKw = [], costUp = 0, buff = null } = {}) {
    const c = S.cards[id];
    S.sheetKind = 'detail';
    const kws = unit ? [...new Set([...unit.kw, ...c.keywords.filter(k => k === 'トリガー'), ...(unit.clone ? ['分身'] : [])])] : [...new Set([...c.keywords, ...extraKw])];
    const stats = c.type === '人'
        ? (unit ? `攻撃 ${unit.atk} ・ 体力 ${unit.hp - unit.dmg}/${unit.hp}` : buff ? `攻撃 ${c.atk + buff.atk} ・ 体力 ${c.hp + buff.hp}（手札で +${buff.atk}/+${buff.hp}）` : `攻撃 ${c.atk} ・ 体力 ${c.hp}`)
        : '術（使ったらすぐ効いて捨て札へ）';
    openSheet(`
      <div class="detail">
        <div class="slot"></div>
        <div class="info">
          <div class="title">${esc(c.name)}</div>
          <div class="meta">コスト ${costUp ? `${c.cost + costUp}（元は${c.cost}）` : c.cost} ・ ${stats}${(c.tribes || []).length ? ` ・ タイプ ${esc(c.tribes.join('・'))}` : ''}</div>
          <div class="fx">${effectsHTML(c) || '<span class="meta">効果なし</span>'}</div>
          ${c.quote ? `<div class="quote">「${esc(c.quote)}」</div>` : ''}
        </div>
      </div>
      ${kwHelpHTML(kws, termsIn(c))}
      ${unit ? `<div class="why">${canText(unit)}</div>` : ''}
      ${why ? `<div class="why">${esc(why)}</div>` : ''}
      <div class="row">
        ${action ? `<button class="btn primary" data-a="go">${esc(action.label)}</button>` : ''}
        <button class="btn" data-a="close">${onClose ? 'もどる' : '閉じる'}</button>
      </div>`, b => {
        b.querySelector('.slot').replaceWith(cardFace(id, { unit, big: true, extraKw, costUp, buff }));
        b.querySelector('[data-a=close]').onclick = () => { closeSheet(); if (onClose) onClose(); };
        if (action) b.querySelector('[data-a=go]').onclick = action.run;
        wireCardLinks(b.querySelector('.fx'), () => showDetail(id, { unit, action, why, onClose, extraKw, costUp, buff }));
    });
    S.sheetBack = onClose;
}

function showPending() {
    const p = S.view.pending;
    const c = S.cards[p.id];
    const doIt = c.type === '術' ? '使う' : '出す', canDo = c.type === '術' ? '使える' : '出せる';
    const fromDeck = p.source === 'castTop';
    S.peek = false;
    S.sheetKind = 'pending';
    openSheet(`
      <h2>${fromDeck ? '山札から！' : 'トリガー！'}</h2>
      <div class="detail">
        <div class="slot"></div>
        <div class="info">
          <div class="title">${esc(c.name)}</div>
          <div class="meta">${fromDeck ? `山札の一番上。タダで${doIt}` : `シールドから手札に入った。タダで${canDo}`}</div>
          <div class="fx">${effectsHTML(c)}</div>
        </div>
      </div>
      ${p.canPlay ? '' : `<div class="why">${c.type === '術' ? '対象がいないので使えない' : '場がいっぱいで出せない'}。手札に入る</div>`}
      <div class="row">
        ${p.canPlay ? `<button class="btn primary" data-a="go">タダで${doIt}</button>` : ''}
        ${p.canPlay && p.forced ? '' : '<button class="btn" data-a="keep">手札に入れる</button>'}
      </div>
      <button class="btn ghost" data-a="peek">盤面を見る</button>`, b => {
        b.querySelector('.slot').replaceWith(cardFace(p.id, { big: true }));
        b.querySelector('[data-a=peek]').onclick = () => { closeSheet(); S.peek = true; renderSelection(); };
        wireCardLinks(b.querySelector('.fx'), showPending);
        const keep = b.querySelector('[data-a=keep]');
        if (keep) keep.onclick = () => { closeSheet(); act({ type: 'tobidasu', play: false }); };
        const go = b.querySelector('[data-a=go]');
        if (go) go.onclick = () => {
            closeSheet();
            const run = (targets, choice) => {
                const extra = choice == null ? {} : { choice };
                if (targets && targets.length) { S.sel = targetSel('tobidasu', p.uid, p.id, targets, choice); renderSelection(); }
                else act({ type: 'tobidasu', play: true, ...extra });
            };
            if (p.modes) showModes(p.id, p.modes, i => run(p.modes[i].targets, i), showPending);
            else run(p.targets, null);
        };
    });
}

/** 「選択」のカード: どれを使うか選ばせる */
function showModes(cardId, modes, onPick, onCancel = closeSheet) {
    const c = S.cards[cardId];
    S.sheetKind = 'modes';
    openSheet(`<h2>「${esc(c.name)}」どっちにする？</h2>
      ${c.modes.map((m, i) => `<button class="btn mode" data-i="${i}" ${modes[i].ok ? '' : 'disabled'}>（${i + 1}）${esc(m.text)}${modes[i].ok ? '' : '<small>（今は使えない）</small>'}</button>`).join('')}
      <button class="btn ghost" data-a="cancel">やめる</button>`, b => {
        b.querySelectorAll('[data-i]').forEach(btn => btn.onclick = () => { closeSheet(); onPick(+btn.dataset.i); });
        b.querySelector('[data-a=cancel]').onclick = () => { closeSheet(); if (onCancel !== closeSheet) onCancel(); };
    });
}

function resultText(winner, reason, me) {
    const title = winner === 'draw' ? '引き分け' : (winner === me ? '勝ち！' : '負け…');
    const cls = winner === 'draw' ? '' : (winner === me ? 'win' : 'lose');
    const why = {
        direct: 'シールド0のところに直接攻撃',
        deckout: S.rules.deckOut === 'territory' ? '山札もシールドも尽きて、引けなくなった' : '山札切れ。シールドの枚数で決着',
        surrender: '降参',
    }[reason] || '';
    return { title, cls, why };
}

function renderResult() {
    const v = S.view;
    const r = resultText(v.winner, v.endReason, v.me);
    const reqd = S.room && S.room.rematch.includes(v.me);
    const oppReq = S.room && S.room.rematch.includes(1 - v.me);
    S.sheetKind = 'result';
    openSheet(`
      <p class="result ${r.cls}">${r.title}</p>
      <p class="reason">${esc(r.why)}</p>
      ${oppReq && !reqd ? '<p class="reason">相手はもう一戦したがってる</p>' : ''}
      <div class="row">
        <button class="btn primary" data-a="again" ${reqd ? 'disabled' : ''}>${reqd ? '相手を待っています' : 'もう一戦'}</button>
        <button class="btn" data-a="top">トップへ</button>
      </div>
      <button class="btn ghost" data-a="board">盤面を見る</button>`, b => {
        b.querySelector('[data-a=again]').onclick = () => socket.emit('rematch');
        b.querySelector('[data-a=top]').onclick = goTop;
        b.querySelector('[data-a=board]').onclick = () => { S.resultHidden = true; closeSheet(); };
    });
}

function showLog() {
    S.sheetKind = 'log';
    const lines = S.log.slice(-80).map(logHTML).join('');
    openSheet(`<h2>ログ</h2><p class="meta">カード名を押すと効果が見られる</p><div class="loglist">${lines || '<span class="meta">まだ何もない</span>'}</div><button class="btn" data-a="close">閉じる</button>`, b => {
        b.querySelector('[data-a=close]').onclick = closeSheet;
        wireCardLinks(b, showLog);
        b.scrollTop = b.scrollHeight;
    });
}

function canText(u) {
    const mine = S.view && S.view.players[S.view.me].field.some(x => x.uid === u.uid);
    const when = S.view && S.view.active === (mine ? S.view.me : 1 - S.view.me) ? '今' : (mine ? '次の自分のターンに' : '相手の次のターンに');
    if (u.can === 'face') return `${when}、${mine ? '相手' : 'あなた'}に直接攻撃できる（緑の枠）`;
    if (u.can === 'unit') return `${when}、${mine ? '相手' : 'あなた'}の人にだけ攻撃できる（黄色の枠）`;
    return `${when}は攻撃できない（枠なし）`;
}

function showCardList() {
    S.sheetKind = 'cards';
    const ids = Object.keys(S.cards);
    const inDeck = ids.filter(id => S.cards[id].inDeck);
    const others = ids.filter(id => !S.cards[id].inDeck);
    const cell = id => {
        const c = S.cards[id];
        const stat = c.type === '人' ? `${c.atk}/${c.hp}` : '術';
        const kw = (c.keywords.length ? `［${c.keywords.join('・')}］` : '') + ((c.tribes || []).length ? ` タイプ${c.tribes.join('・')}` : '');
        const fx = c.effects.map(e => (e.name ? `【${e.name}】` : '') + e.text).join(' ');
        return `<div class="cell" data-id="${esc(id)}"><div class="slot"></div><div><div class="t">${esc(c.name)}</div><div class="d">コスト${c.cost} ${stat} ${esc(kw)}<br>${esc(fx).replace(/\n/g, '<br>')}</div></div></div>`;
    };
    const probs = S.problems.length
        ? `<div class="problems"><b>cards.csv の直す所</b><br>${S.problems.map(p => `${p.line}行目 ${esc(p.name || p.id)}：${p.errors.map(esc).join(' / ')}`).join('<br>')}</div>`
        : '';
    openSheet(`<h2>カード一覧（デッキ ${inDeck.length}枚）</h2>${probs}
      <div class="cardgrid">${inDeck.map(cell).join('')}</div>
      ${others.length ? `<h2>効果で出てくるもの</h2><div class="cardgrid">${others.map(cell).join('')}</div>` : ''}
      <button class="btn" data-a="close">閉じる</button>`, b => {
        b.querySelectorAll('.cell').forEach(c => {
            c.querySelector('.slot').replaceWith(cardFace(c.dataset.id, {}));
            c.onclick = () => showDetail(c.dataset.id, {});
        });
        b.querySelector('[data-a=close]').onclick = closeSheet;
    });
}

// ルール画面の「効果の文に出てくる言葉」（タイミングと、効果で使う言葉）
const RULE_TERMS = [
    ['登場時', '場に出たときに起きる'],
    ['ラストワード', '倒れたときに起きる'],
    ['攻撃時', '攻撃したときに起きる'],
    ['ターン終了時', '自分のターンの終わりに起きる'],
    ['リリース', '（リリース2なら）自分の捨て札から、コストが2以下の人を1体場に出す。コストの大きい人から選ばれる（同じならランダム）。出しても登場時は起きない'],
    ['リアニメイト', 'リリースと同じ（リアニメイト5なら、コスト5以下の人を1体）'],
    ['除外', '捨て札にも行かずに、その試合から消える（消えたカードは両方に見える）'],
    ['消滅', '場の人が消える。ラストワードは起きず、捨て札にも行かない（除外に入る）'],
    ['選択', '（1）（2）…のどれか1つを、使うときに選ぶ'],
];

function showRules() {
    S.sheetKind = 'rules';
    const R = S.rules;
    const size = R.deckSize || S.deck.length, copies = R.maxCopies || 2;
    openSheet(`<h2>ルール</h2>
      <div class="rules">
        <h3>準備</h3>
        <ul>
          <li>デッキは${size}枚。同じカードは${copies}枚まで。最初の画面の「デッキを組む」で自分で組める（そのスマホに10個まで保存。名前・種類・コスト・キーワードで絞り込める）。対戦では「使うデッキ」で選んだものを使う（そろっていなければおまかせ）</li>
          <li>CPU の強さは「CPUの強さ」で選べる。かんたん＝ときどき変な手を打つ。ふつう＝1手先を読む。バカ強い＝このターンの動きを全部ためして、相手の殴り返しまで読む（相手の手札は見ない）。チート＝バカ強いの読みに加えて、自分の手札を山札のいちばん都合のいいカードとすり替え、ランダムな効果は一番いい目を出す（あなたの山札・シールド・手札には触らない）</li>
          <li>CPU のデッキは「CPUのデッキ」で選べる。いろいろ＝試合ごとにテーマのちがうデッキ（速攻・守り・トリガー・タイプ など）、または自分が組んだデッキ。名前の横に出る</li>
          <li>山札から${R.territory}枚を裏向きで「シールド」にし、${R.openingHand}枚が手札</li>
          <li>${R.firstTerritory != null && R.firstTerritory !== R.territory ? `先攻はシールド${R.firstTerritory}枚で、` : '先攻は'}最初のターンにカードを引かない。後攻は「おまけ」（0コストでマナ+1）を1枚もらう</li>
        </ul>
        <h3>自分のターン</h3>
        <ul>
          <li>カードを1枚引く。マナの上限が1増えて（最大${R.maxMana}）、全部回復する</li>
          <li>マナを払って、手札の人を場に出す（${R.fieldMax}人まで）／術を使う。順番も枚数も自由</li>
          <li>場の人で攻撃する。出したターンは攻撃できない（疾走・突進は例外）</li>
          <li>手札は${R.handMax}枚まで。それより多く入ってきたカードは捨て札へ</li>
        </ul>
        <h3>攻撃</h3>
        <ul>
          <li>相手の人を殴ると、お互いに攻撃力ぶんのダメージ。ダメージは次のターンにも残る</li>
          <li>相手の場に「守護」持ちがいなければ、相手に直接攻撃できる。当たると相手のシールドが1枚、相手の手札に入る</li>
          <li>${R.battleDeathBreaks ? '戦闘で倒された人の持ち主も、シールドを1枚手札に入れる（術で倒されたときは入らない）' : '人が倒されてもシールドは割れない。割れるのは直接攻撃を受けたときと、シールドを削る効果のときだけ'}</li>
          <li>シールドから入ったカードが「トリガー」持ちなら、その場でタダで出せる（術ならタダで使える）</li>
        </ul>
        <h3>勝ち負け</h3>
        <ul>
          <li>シールドが0枚の相手に直接攻撃したら勝ち</li>
          <li>${R.deckOut === 'territory' ? '山札が無いときは、引く代わりにシールドが1枚手札に入る。シールドも無くて引けなかったら負け' : '山札が無くて引けなくなったら、シールドの多い方の勝ち（同じなら引き分け）'}</li>
          <li>メニューの「降参する」で負けを認められる</li>
        </ul>
        <h3>カードの効果</h3>
        <ul>
          <li>人の効果は、書いてあるとき（登場時・ラストワードなど。下のキーワードを見てね）に起きる</li>
          <li>術は使ったらすぐ効いて、捨て札へ</li>
          <li>効果で出てきた人は、倒れると捨て札に行かずに消える（手札に戻されたときは手札に入って、ふつうのカードになる）</li>
          <li>「それに」「それは」の「それ」は、直前に場に出した人・手札に加えたカード</li>
          <li>X の数え方はカードの文に書いてある。試合中は文の後ろに今の X が出る</li>
          <li>タイプは仲間の印。そのタイプの人を数えるカードがある</li>
          <li>条件を満たした手札は黄色く光る（別のカードに変わった、「Xが N 以上なら」に届いた など）</li>
          <li>手札のコストの数字が赤いときは、相手の効果でコストが上がっている</li>
        </ul>
        <h3>キーワード</h3>
        <p class="meta">人についている能力</p>
        ${kwHelpHTML(Object.keys(S.kwHelp))}
        <p class="meta">効果の文に出てくる言葉</p>
        ${kwHelpHTML([], RULE_TERMS)}
        <h3>画面の見方</h3>
        <ul>
          <li>場の人の枠の色: 緑＝相手に直接攻撃できる、黄色＝相手の人にだけ攻撃できる、枠なし＝攻撃できない。相手の人の色は「相手の次のターンに」どうなるか</li>
          <li>威圧を持つ人は、まわりがメラメラ燃えている</li>
          <li>カードを押すと詳しい説明が出る。効果の文やログの「カード名」を押すと、そのカードが見られる</li>
          <li>「捨て札」で、両方の捨て札と除外されたカードが見られる。相手が何をしたかは、真ん中のログとメニューの「ログ」で見られる</li>
        </ul>
      </div>
      <button class="btn" data-a="close">閉じる</button>`, b => { b.querySelector('[data-a=close]').onclick = closeSheet; });
}

// ============================================================
// デッキを組む（このスマホに保存する。20枚・同じカードは2枚まで。そろっていなければおまかせで遊ぶ）
// ============================================================

// デッキはいくつも保存できる（miuchi.decks）。対戦では「使うデッキ」（miuchi.deckUse）で選んだものを使う
const MAX_DECKS = 10;
function loadDecks() {
    let list = null;
    try { list = JSON.parse(LS.get('miuchi.decks') || 'null'); } catch { }
    if (!Array.isArray(list)) {
        // 前の「1つだけ保存」から引っ越す
        list = [];
        let old = null;
        try { old = JSON.parse(LS.get('miuchi.deck') || 'null'); } catch { }
        if (Array.isArray(old) && old.length) {
            list.push({ id: newDeckId(), name: 'デッキ1', cards: old });
            LS.set('miuchi.deckUse', list[0].id);
        }
        saveDecks(list);
    }
    return list.filter(d => d && d.id && Array.isArray(d.cards));
}
function saveDecks(list) { LS.set('miuchi.decks', JSON.stringify(list)); }
function newDeckId() { return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function deckUseId() { return LS.get('miuchi.deckUse', 'starter'); }
function deckProblemHere(ids) {
    const R = S.rules;
    if (!ids || ids.length !== R.deckSize) return `${R.deckSize}枚ちょうどにしてね`;
    const count = {};
    for (const id of ids) {
        if (!S.pool.includes(id)) return '今は使えないカードが入っている';
        count[id] = (count[id] || 0) + 1;
        if (count[id] > R.maxCopies) return `同じカードは${R.maxCopies}枚まで`;
    }
    return null;
}
/** 対戦に持っていくデッキ。おまかせを選んでいる・そろっていなければ null（＝おまかせ） */
function usableDeck() {
    const d = loadDecks().find(x => x.id === deckUseId());
    return d && !deckProblemHere(d.cards) ? d.cards : null;
}
/** 最初の画面の「使うデッキ」 */
function renderDeckStatus() {
    const sel = $('#deckUse');
    if (!sel || !S.rules.deckSize) return;
    const list = loadDecks();
    sel.innerHTML = '<option value="starter">おまかせ</option>' + list.map(d =>
        `<option value="${esc(d.id)}">${esc(d.name)}${deckProblemHere(d.cards) ? `（未完成 ${d.cards.length}/${S.rules.deckSize}）` : ''}</option>`).join('');
    sel.value = list.some(d => d.id === deckUseId()) ? deckUseId() : 'starter';
    const d = list.find(x => x.id === sel.value);
    $('#deckStatus').textContent = d && deckProblemHere(d.cards) ? 'このデッキはまだそろっていないので、対戦はおまかせデッキになる' : '';
    renderCpuDeck();
}
$('#deckUse').onchange = e => { LS.set('miuchi.deckUse', e.target.value); renderDeckStatus(); };

/** CPU に使わせるデッキ。null＝いろいろ（毎回テーマを選んで組む）、{ deck, name }＝決まったデッキ */
function cpuDeckChoice() {
    const v = LS.get('miuchi.cpuDeck', 'theme');
    if (v === 'starter') return { deck: S.deck.slice(), name: 'おまかせ' };
    const d = loadDecks().find(x => x.id === v);
    return d && !deckProblemHere(d.cards) ? { deck: d.cards.slice(), name: d.name } : null;
}
function renderCpuDeck() {
    const sel = $('#cpuDeck');
    if (!sel || !S.rules.deckSize) return;
    const list = loadDecks().filter(d => !deckProblemHere(d.cards)); // そろっているデッキだけ
    sel.innerHTML = '<option value="theme">いろいろ（毎回ちがうテーマ）</option><option value="starter">おまかせ</option>'
        + list.map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
    const v = LS.get('miuchi.cpuDeck', 'theme');
    sel.value = v === 'theme' || v === 'starter' || list.some(d => d.id === v) ? v : 'theme';
}
$('#cpuDeck').onchange = e => LS.set('miuchi.cpuDeck', e.target.value);
// CPU の強さ: かんたん / ふつう / バカ強い / チート（次に CPU と対戦するときから）
$('#cpuLevel').value = ['easy', 'normal', 'hard', 'cheat'].includes(LS.get('miuchi.cpuLevel', 'normal')) ? LS.get('miuchi.cpuLevel', 'normal') : 'normal';
$('#cpuLevel').onchange = e => LS.set('miuchi.cpuLevel', e.target.value);
socket.on('cards', () => renderDeckStatus());

// 組んでいるデッキ（保存するまでは、保存してあるものは変わらない）
let editId = null, editName = '', editDeck = [], editSaved = '[]';
// カードの絞り込み（デッキを組む画面を開いているあいだ覚えておく）
const filt = { type: 'all', cost: 'all', kw: '', q: '', only: false };

function newDeck(list) {
    let k = list.length + 1;
    while (list.some(d => d.name === 'デッキ' + k)) k++;
    return { id: newDeckId(), name: 'デッキ' + k, cards: [] };
}
function startEdit(d) {
    editId = d.id; editName = d.name;
    editDeck = d.cards.filter(id => S.pool.includes(id));
    editSaved = JSON.stringify(editDeck);
}
const editDirty = () => JSON.stringify(editDeck) !== editSaved;
function openDeckEditor() {
    const list = loadDecks();
    startEdit(list.find(d => d.id === deckUseId()) || list[0] || newDeck(list));
    show('deck');
    renderDeckEditor();
}
function renderDeckPick() {
    const list = loadDecks();
    const known = list.some(d => d.id === editId);
    $('#deckPick').innerHTML = list.map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')
        + (known ? '' : `<option value="${esc(editId)}">${esc(editName)}（まだ保存していない）</option>`)
        + (list.length < MAX_DECKS ? '<option value="+">＋ 新しいデッキ</option>' : '');
    $('#deckPick').value = editId;
    $('#btnDeckDelete').disabled = !known;
}
function renderDeckEditor() {
    const R = S.rules;
    renderDeckPick();
    $('#deckCount').textContent = editDeck.length;
    $('#deckSize').textContent = '/' + R.deckSize;
    const problem = deckProblemHere(editDeck);
    $('#deckMsg').textContent = problem ? problem : 'このデッキで遊べる';
    $('#deckMsg').classList.toggle('ok', !problem);

    // コストの山（1〜6以上）。人と術を色分け
    const bins = [1, 2, 3, 4, 5, 6].map(c => ({ c, p: 0, s: 0 }));
    for (const id of editDeck) {
        const card = S.cards[id];
        const b = bins[Math.min(Math.max(card.cost, 1), 6) - 1];
        if (card.type === '人') b.p++; else b.s++;
    }
    const max = Math.max(4, ...bins.map(b => b.p + b.s));
    $('#deckCurve').innerHTML = bins.map(b => `
      <div class="bin"><div class="bars"><i class="s" style="height:${b.s / max * 100}%"></i><i class="p" style="height:${b.p / max * 100}%"></i></div>
      <span>${b.c === 6 ? '6+' : b.c}</span></div>`).join('') +
      `<div class="legend"><i class="p"></i>人 ${editDeck.filter(id => S.cards[id].type === '人').length}　<i class="s"></i>術 ${editDeck.filter(id => S.cards[id].type === '術').length}</div>`;
    renderDeckFilter();
    renderDeckGrid();
}

/** 絞り込みの欄（文字を打っている最中に作り直さないよう、最初の1回だけ作る） */
function renderDeckFilter() {
    const box = $('#deckFilter');
    if (!box.dataset.built) {
        box.dataset.built = '1';
        const tribes = [...new Set(S.pool.flatMap(id => S.cards[id].tribes || []))];
        const kwOpts = [...Object.keys(S.kwHelp), 'ラストワード', '登場時', 'リリース', ...tribes.map(t => 'タイプ:' + t)];
        const chip = (k, v, label) => `<button class="chip" data-k="${k}" data-v="${v}">${label}</button>`;
        box.innerHTML = `
          <div class="frow">${chip('type', 'all', 'すべて')}${chip('type', '人', '人')}${chip('type', '術', '術')}<span class="fsep"></span>
            ${['all', '1', '2', '3', '4', '5', '6'].map(c => chip('cost', c, c === 'all' ? '全コスト' : c === '6' ? '6+' : c)).join('')}</div>
          <div class="frow">
            <select id="fKw"><option value="">キーワード・タイプ</option>${kwOpts.map(k => `<option value="${esc(k)}">${esc(k.replace('タイプ:', 'タイプ '))}</option>`).join('')}</select>
            <input id="fQ" type="search" placeholder="名前・効果でさがす" autocomplete="off">
            <label class="fonly"><input type="checkbox" id="fOnly">入れたものだけ</label>
          </div>`;
        box.querySelectorAll('.chip').forEach(b => b.onclick = () => { filt[b.dataset.k] = b.dataset.v; renderDeckFilter(); renderDeckGrid(); });
        $('#fKw').onchange = e => { filt.kw = e.target.value; renderDeckGrid(); };
        $('#fQ').oninput = e => { filt.q = e.target.value; renderDeckGrid(); };
        $('#fOnly').onchange = e => { filt.only = e.target.checked; renderDeckGrid(); };
    }
    box.querySelectorAll('.chip').forEach(b => b.classList.toggle('on', filt[b.dataset.k] === b.dataset.v));
    $('#fKw').value = filt.kw; $('#fOnly').checked = filt.only;
    if ($('#fQ').value !== filt.q) $('#fQ').value = filt.q;
}
function passFilter(id, n) {
    const c = S.cards[id];
    if (filt.type !== 'all' && c.type !== filt.type) return false;
    if (filt.cost !== 'all') {
        const k = +filt.cost;
        if (k === 6 ? c.cost < 6 : k === 1 ? c.cost > 1 : c.cost !== k) return false;
    }
    if (filt.kw) {
        if (filt.kw.startsWith('タイプ:')) { if (!(c.tribes || []).includes(filt.kw.slice(4))) return false; }
        else if (!c.keywords.includes(filt.kw) && !c.effects.some(e => e.text.includes(filt.kw))) return false;
    }
    const q = filt.q.trim();
    if (q && !c.name.includes(q) && !c.effects.some(e => e.text.includes(q))) return false;
    if (filt.only && !n) return false;
    return true;
}
function renderDeckGrid() {
    const R = S.rules;
    const count = {};
    for (const id of editDeck) count[id] = (count[id] || 0) + 1;
    // カード（コスト順）
    const grid = $('#deckGrid');
    grid.innerHTML = '';
    const ids = S.pool.slice().sort((a, b) => S.cards[a].cost - S.cards[b].cost || (S.cards[a].type > S.cards[b].type ? 1 : -1))
        .filter(id => passFilter(id, count[id] || 0));
    if (!ids.length) grid.appendChild(el('p', 'sub fnone', '当てはまるカードが無い'));
    for (const id of ids) {
        const n = count[id] || 0;
        const cell = el('div', 'dcell' + (n ? ' in' : ''));
        const face = cardFace(id, { cost: true });
        face.onclick = () => showDetail(id, {});
        const ctl = el('div', 'dctl');
        const minus = el('button', 'btn', '−'); minus.disabled = !n;
        const plus = el('button', 'btn', '+'); plus.disabled = n >= R.maxCopies || editDeck.length >= R.deckSize;
        minus.onclick = () => { editDeck.splice(editDeck.lastIndexOf(id), 1); renderDeckEditor(); };
        plus.onclick = () => { editDeck.push(id); renderDeckEditor(); };
        ctl.append(minus, el('b', '', n), plus);
        cell.append(face, ctl);
        grid.appendChild(cell);
    }
}
$('#btnDeck').onclick = openDeckEditor;
$('#deckPick').onchange = e => {
    const v = e.target.value;
    if (editDirty() && !confirm('保存しないで切りかえる？')) { e.target.value = editId; return; }
    const list = loadDecks();
    startEdit(v === '+' ? newDeck(list) : list.find(d => d.id === v));
    renderDeckEditor();
};
$('#btnDeckRename').onclick = () => {
    const n = prompt('デッキの名前', editName);
    if (!n || !n.trim()) return;
    editName = n.trim().slice(0, 16);
    const list = loadDecks(), d = list.find(x => x.id === editId);
    if (d) { d.name = editName; saveDecks(list); }
    renderDeckEditor();
};
$('#btnDeckDelete').onclick = () => {
    if (!confirm(`「${editName}」を消す？`)) return;
    const rest = loadDecks().filter(d => d.id !== editId);
    saveDecks(rest);
    if (deckUseId() === editId) LS.set('miuchi.deckUse', rest[0] ? rest[0].id : 'starter');
    startEdit(rest[0] || newDeck(rest));
    renderDeckEditor();
    toast('消した');
};
$('#btnDeckBack').onclick = () => {
    if (editDirty() && !confirm('保存しないで戻る？')) return;
    show('top'); renderDeckStatus();
};
$('#btnDeckSave').onclick = () => {
    const list = loadDecks(), d = list.find(x => x.id === editId);
    if (d) { d.cards = editDeck.slice(); d.name = editName; }
    else list.push({ id: editId, name: editName, cards: editDeck.slice() });
    saveDecks(list);
    LS.set('miuchi.deckUse', editId); // 保存したデッキを次の対戦で使う
    toast(deckProblemHere(editDeck) ? `「${editName}」を保存した（まだそろっていないので、対戦はおまかせデッキ）` : `「${editName}」を保存した。次の対戦からこのデッキを使う`, 2600);
    show('top'); renderDeckStatus();
};
$('#btnDeckStarter').onclick = () => { editDeck = S.deck.slice(); renderDeckEditor(); };
$('#btnDeckClear').onclick = () => { if (confirm('全部外す？')) { editDeck = []; renderDeckEditor(); } };

// ============================================================
// 捨て札・除外（両方の。新しい順）
// ============================================================

function showGrave() {
    const v = S.view;
    if (!v) return;
    const me = v.me, op = 1 - me;
    S.sheetKind = 'grave';
    const sec = (title, ids) => `<h2>${esc(title)}（${ids.length}）</h2>` +
        (ids.length ? `<div class="gravegrid">${ids.slice().reverse().map(id => `<div class="slot" data-id="${esc(id)}"></div>`).join('')}</div>` : '<p class="meta">まだ無い</p>');
    const O = v.players[op], P = v.players[me];
    openSheet(`
      ${sec(`${O.name}の捨て札`, O.grave)}
      ${O.exile && O.exile.length ? sec(`${O.name}の除外`, O.exile) : ''}
      ${sec('あなたの捨て札', P.grave)}
      ${P.exile && P.exile.length ? sec('あなたの除外', P.exile) : ''}
      <button class="btn" data-a="close">閉じる</button>`, b => {
        b.querySelectorAll('.slot').forEach(sl => {
            const id = sl.dataset.id;
            const face = cardFace(id, { cost: true });
            face.onclick = () => showDetail(id, {});
            sl.replaceWith(face);
        });
        b.querySelector('[data-a=close]').onclick = closeSheet;
    });
}
$('#btnGrave').onclick = showGrave;

// ============================================================
// 更新パッチ（公開するたびに、前の版とのカードの違いを自動でまとめたもの）
// まだ見ていない更新があれば、トップに戻ったときに1回だけ出す。トップの「更新内容」からいつでも見られる
// ============================================================

function showPatches(list, title = '更新内容') {
    S.sheetKind = 'patches';
    const items = list.slice().reverse().map(p => `
      <div class="patch">
        <div class="pdate">${esc(p.date)}</div>
        <ul>${p.lines.map(l => {
            const m = l.match(/^【(.+?)】(.*)$/);
            return m ? `<li><span class="ptag ptag-${esc(m[1])}">${esc(m[1])}</span>${esc(m[2])}</li>` : `<li>${esc(l)}</li>`;
        }).join('')}</ul>
      </div>`).join('');
    openSheet(`<h2>${esc(title)}</h2>${items || '<p class="meta">まだ更新はない</p>'}<button class="btn" data-a="close">閉じる</button>`, b => {
        b.querySelector('[data-a=close]').onclick = () => {
            const last = S.patches && S.patches[S.patches.length - 1];
            if (last) LS.set('miuchi.seenPatch', last.id);
            closeSheet();
        };
    });
}
function maybeShowPatches() {
    const list = S.patches || [];
    if (!list.length || S.view || S.sheetKind) return; // 試合中や、ほかの画面を開いているときは出さない
    const seen = LS.get('miuchi.seenPatch');
    if (seen === list[list.length - 1].id) return;
    const i = list.findIndex(p => p.id === seen);
    showPatches(i >= 0 ? list.slice(i + 1) : list.slice(-1), '更新がありました');
}
$('#btnPatches').onclick = () => showPatches((S.patches || []).slice(-10));

// ============================================================
// デッキの複製とデッキコード
//   コードは「MC1-」のあとに、カード番号（c27→27）を36進2桁ずつ並べたもの。LINE などで送って貼り付ければ同じデッキになる
// ============================================================

function deckToCode(ids) {
    const nums = ids.map(id => (/^c\d+$/.test(id) ? +id.slice(1) : null));
    if (nums.some(n => n == null || n > 1295)) return 'MCJ-' + btoa(unescape(encodeURIComponent(JSON.stringify(ids))));
    return 'MC1-' + nums.sort((a, b) => a - b).map(n => n.toString(36).padStart(2, '0')).join('');
}
function codeToDeck(text) {
    const s = String(text || '');
    let m = s.match(/MC1-([0-9a-z]+)/i);
    if (m && m[1].length % 2 === 0) {
        const ids = [];
        for (let i = 0; i < m[1].length; i += 2) {
            const n = parseInt(m[1].slice(i, i + 2), 36);
            ids.push('c' + (n < 100 ? String(n).padStart(2, '0') : String(n)));
        }
        return ids;
    }
    m = s.match(/MCJ-([A-Za-z0-9+/=]+)/);
    if (m) { try { const ids = JSON.parse(decodeURIComponent(escape(atob(m[1])))); if (Array.isArray(ids)) return ids.map(String); } catch { } }
    return null;
}
function uniqueDeckName(list, base) {
    let name = base, k = 2;
    while (list.some(d => d.name === name)) name = `${base}${k++}`;
    return name.slice(0, 16);
}
$('#btnDeckCopy').onclick = () => {
    const list = loadDecks();
    if (list.length >= MAX_DECKS) return toast(`デッキは${MAX_DECKS}個まで`);
    const d = { id: newDeckId(), name: uniqueDeckName(list, editName + 'のコピー'), cards: editDeck.slice() };
    list.push(d);
    saveDecks(list);
    startEdit(d);
    renderDeckEditor();
    toast(`「${d.name}」を作った`);
};
$('#btnDeckCode').onclick = () => {
    const code = deckToCode(editDeck);
    const warn = deckProblemHere(editDeck);
    S.sheetKind = 'deckcode';
    openSheet(`<h2>「${esc(editName)}」のデッキコード</h2>
      ${warn ? `<p class="why">${esc(warn)}（このままでも送れる）</p>` : ''}
      <textarea class="codebox" readonly>${esc(code)}</textarea>
      <div class="row"><button class="btn primary" data-a="copy">コピー</button><button class="btn" data-a="share">送る</button></div>
      <button class="btn ghost" data-a="close">閉じる</button>`, b => {
        const ta = b.querySelector('.codebox');
        ta.onclick = () => ta.select();
        b.querySelector('[data-a=copy]').onclick = async () => {
            try { await navigator.clipboard.writeText(code); toast('コピーした'); }
            catch { ta.select(); toast('選んだので、長押しでコピーしてね', 2400); }
        };
        b.querySelector('[data-a=share]').onclick = async () => {
            const text = `身内カードのデッキ「${editName}」 ${code}`;
            try { if (navigator.share) await navigator.share({ text }); else { await navigator.clipboard.writeText(text); toast('コピーした'); } } catch { }
        };
        b.querySelector('[data-a=close]').onclick = closeSheet;
    });
};
$('#btnDeckImport').onclick = () => {
    S.sheetKind = 'deckimport';
    openSheet(`<h2>デッキコードを読み込む</h2>
      <p class="meta">もらったコードを貼り付けてね（前後に文字が付いていても大丈夫）</p>
      <textarea class="codebox" placeholder="MC1-…"></textarea>
      <p class="why" id="importErr"></p>
      <div class="row"><button class="btn primary" data-a="go">読み込む</button><button class="btn" data-a="close">やめる</button></div>`, b => {
        const ta = b.querySelector('.codebox');
        ta.focus();
        b.querySelector('[data-a=close]').onclick = closeSheet;
        b.querySelector('[data-a=go]').onclick = () => {
            const ids = codeToDeck(ta.value);
            const err = m => { b.querySelector('#importErr').textContent = m; };
            if (!ids || !ids.length) return err('コードが読めない');
            const unknown = ids.filter(id => !S.pool.includes(id));
            if (unknown.length) return err(`今は使えないカードが${unknown.length}枚入っている（公開版が古いかも。読み直してみて）`);
            const list = loadDecks();
            if (list.length >= MAX_DECKS) return err(`デッキは${MAX_DECKS}個まで。いらないデッキを消してね`);
            const d = { id: newDeckId(), name: uniqueDeckName(list, 'もらったデッキ'), cards: ids };
            list.push(d);
            saveDecks(list);
            closeSheet();
            startEdit(d);
            renderDeckEditor();
            toast(`「${d.name}」として読み込んだ${deckProblemHere(ids) ? '（まだそろっていない）' : ''}`, 2400);
        };
    });
};

