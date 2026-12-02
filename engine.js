// engine.js — 対戦のルール本体。サーバーだけが持つ（画面はこの結果を表示するだけ）
//
// 骨組みは蟲神器→デュエマのシールド、マナと殴り合いはシャドバ寄り（ユーザーの指定）:
//   - デッキ20枚。開始時に山札から4枚を裏向きで「シールド」に（両者4枚）、4枚を手札に
//   - マナは毎ターン最大+1（上限10）、ターンの始めに全回復
//   - 人は攻撃/体力を持ち、殴り合うと互いにダメージ。ダメージはターンをまたいで残る
//   - 出したターンは攻撃できない（疾走・突進は例外）
//   - 相手の場に「守護」持ちがいなければ直接攻撃できる。当たると相手のシールドが1枚手札に入る
//     （蟲神器式の「場が空のときだけ」も directAttack で選べる。CPU戦で測ると引き分けが2割出たので外した）
//   - 先攻は最初のターンに引かない。後攻は「おまけ」（0コスト・マナ+1）を1枚もらう
//   - 人が倒されてもシールドは割れない（デュエマ式。割れるのは直接攻撃とカードの効果だけ）
//   - シールドが0枚のときに直接攻撃されたら負け
//   - 山札が無いときは、引く代わりに自分のシールドが1枚手札に入る。シールドも無くて引けなかったら負け
//     （「シールドの多い方の勝ち」は deckOut:'compare'。今のルールだと引き分けが9割近くになるので使わない）

(function () {
'use strict';

const RULES = {
    territory: 4,               // シールドの枚数（両者同じ）
    deckSize: 20,               // デッキの枚数（各自で組むとき）
    maxCopies: 2,               // 同じカードは何枚まで
    openingHand: 4,
    secondHandBonus: 0,      // 後攻の初期手札の上乗せ
    firstPlayerDraws: false, // 先攻1ターン目にドローするか
    maxMana: 10,
    fieldMax: 5,
    handMax: 9,
    directAttack: 'anytime',    // 'anytime'＝守護持ちがいなければいつでも / 'emptyField'＝相手の場が空のときだけ（蟲神器式）
    battleDeathBreaks: false,   // true なら戦闘で倒された人の持ち主もシールドを1枚手札に入れる（蟲神器式）。今はデュエマ式で割れない
    secondBonusCard: 't02',     // 後攻が最初に手札にもらうおまけカードの id（t02＝0コストでマナ+1）
    firstTerritory: null,       // 先攻だけシールドの枚数を変える（null なら territory と同じ）
    secondStartMana: 0,         // 後攻の最大マナの初期値（1 なら後攻1ターン目から2マナ）
    deckOut: 'territory',       // 山札が無くて引けないとき: 'compare'＝シールドの多い方の勝ち / 'territory'＝代わりにシールドを1枚手札へ（それも無ければ負け）
};

function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// ------------------------------------------------------------
// 生成
// ------------------------------------------------------------

/**
 * @param {object} o
 * @param {object} o.cards   loadCards().cards
 * @param {string[][]} o.decks  [先手側のデッキ, 後手側のデッキ]（id の配列）。座席順
 * @param {string[]} o.names
 * @param {number} o.first   先攻の座席 0/1
 * @param {number} [o.seed]
 */
function createGame({ cards, decks, names, first = 0, seed = Date.now(), rules = {} }) {
    const s = {
        rules: { ...RULES, ...rules },
        cards,
        rng: mulberry32(seed),
        seq: 1,
        first,
        active: first,
        turn: 0,            // 全体のターン数
        pending: [],        // 割り込みの選択待ち（トリガー）
        history: [],        // この試合で使った（出した）カードの id。両者ぶん、順に
        winner: null,       // 0 / 1 / 'draw'
        endReason: null,
        events: [],
        players: [0, 1].map(i => ({
            name: names[i],
            deck: [],
            hand: [],      // { uid, id }
            field: [],     // ユニット
            territory: [], // カード id（裏向き）
            grave: [],
            exile: [],     // 除外（もう戻らない）
            maxMana: 0,
            mana: 0,
            turns: 0,
        })),
    };
    for (let i = 0; i < 2; i++) {
        const p = s.players[i];
        p.deck = shuffle(decks[i].slice(), s.rng);
        const tn = i === first && s.rules.firstTerritory != null ? s.rules.firstTerritory : s.rules.territory;
        p.territory = p.deck.splice(0, tn);
        const n = s.rules.openingHand + (i === first ? 0 : s.rules.secondHandBonus);
        for (const id of p.deck.splice(0, n)) p.hand.push({ uid: s.seq++, id });
        if (i !== first) p.maxMana = s.rules.secondStartMana;
        if (i !== first && s.rules.secondBonusCard && cards[s.rules.secondBonusCard]) {
            p.hand.push({ uid: s.seq++, id: s.rules.secondBonusCard, bonus: true });
        }
    }
    emit(s, { t: 'start', first });
    startTurn(s, first);
    return s;
}

// ------------------------------------------------------------
// 小物
// ------------------------------------------------------------

function emit(s, e) { s.events.push(e); }
function other(i) { return 1 - i; }
function def(s, id) { return s.cards[id]; }
function hpLeft(u) { return u.hp - u.dmg; }
function hasKw(u, k) { return u.kw.includes(k); }

function findUnit(s, uid) {
    for (let i = 0; i < 2; i++) {
        const u = s.players[i].field.find(u => u.uid === uid);
        if (u) return u;
    }
    return null;
}

/** 手札のその1枚を出すのに要るマナ（「相手の手札のコストを+N」で上がっていれば足す） */
function costOf(s, card) {
    return Math.max(0, def(s, card.id).cost + (card.cu ? card.cu.n : 0));
}
/** エンハンス: 使うときにマナがN以上あれば、自動でNマナ払って強い方の効果になる。払うマナ（使えないなら 0） */
function enhanceCost(s, p, card) {
    const d = def(s, card.id);
    if (!d.enhance) return 0;
    const n = d.enhance.n + (card.cu ? card.cu.n : 0);
    return n > costOf(s, card) && p.mana >= n ? n : 0;
}
/** 手札でコストが上がっている枚数ぶんの一番大きい上げ幅（画面の印用） */
function handCostUp(p) {
    return Math.max(0, ...p.hand.map(c => (c.cu ? c.cu.n : 0)));
}

/** 人が場に出たときの記録。p.entered は自分の場に出た人の数、p.fieldLog はその id（どちらも効果で出た写しを含む） */
function noteEntered(s, p, u) {
    p.entered = (p.entered || 0) + 1;
    (p.fieldLog = p.fieldLog || []).push(u.id);
}

/** 自分の場に人が出たあと: 場にいる自分の他の人の「自分の他の人が場に出たとき」を起こす。出てきた人が「それ」 */
let allyDepth = 0;
function allyEntered(s, p, u) {
    if (allyDepth > 4) return; // 「出たとき、出す」の連鎖で止まらなくならないように
    allyDepth++;
    try {
        for (const x of p.field.slice()) {
            if (x.uid === u.uid || x.destroyed || x.hp - x.dmg <= 0 || !p.field.includes(x)) continue;
            for (const eff of def(s, x.id).effects) {
                if (eff.timing === '味方登場時') runEffect(s, { side: x.owner, selfUid: x.uid, cardId: x.id, selfToken: !!x.token, it: u }, eff);
            }
        }
    } finally { allyDepth--; }
}

function makeUnit(s, owner, id, uid = s.seq++) {
    const d = def(s, id);
    return {
        uid, id, owner,
        atk: d.atk, hp: d.hp, dmg: 0,
        kw: d.keywords.filter(k => k !== 'トリガー'),
        sick: true,
        attacks: 0,
        token: !d.inDeck,
    };
}

function addToHand(s, pi, id, from) {
    const p = s.players[pi];
    if (p.hand.length >= s.rules.handMax) {
        p.grave.push(id);
        emit(s, { t: 'burn', side: pi, id, from });
        return null;
    }
    const card = { uid: s.seq++, id };
    p.hand.push(card);
    return card;
}

/** 山札から出た人に、山札で育ったぶん（「自分の山札の人全てを+1/+1」）を足す。card は手札の札か場の人 */
function deckBuffTo(s, p, card) {
    if (!p.deckBuff || !card || def(s, card.id).type !== '人') return;
    if ('dmg' in card) { card.atk += p.deckBuff.atk; card.hp += p.deckBuff.hp; }
    else { card.ba = (card.ba || 0) + p.deckBuff.atk; card.bh = (card.bh || 0) + p.deckBuff.hp; }
}

function drawCard(s, pi, from = 'deck') {
    const p = s.players[pi];
    if (!p.deck.length) return false;
    const id = p.deck.shift();
    const card = addToHand(s, pi, id, 'deck');
    deckBuffTo(s, p, card);
    if (card) emit(s, { t: 'draw', side: pi, id, uid: card.uid, secret: true });
    return true;
}

function endGame(s, winner, reason) {
    if (s.winner !== null) return;
    s.winner = winner;
    s.endReason = reason;
    s.pending = [];
    emit(s, { t: 'end', winner, reason });
}

// ------------------------------------------------------------
// ターン
// ------------------------------------------------------------

function startTurn(s, pi) {
    if (s.winner !== null) return;
    s.active = pi;
    s.turn++;
    const p = s.players[pi];
    p.turns++;
    for (const q of s.players) q.played = 0;
    p.maxMana = Math.min(s.rules.maxMana, p.maxMana + 1);
    p.mana = p.maxMana;
    for (const u of p.field) { u.sick = false; u.attacks = 0; }
    emit(s, { t: 'turn', side: pi, turn: s.turn });

    const skipDraw = pi === s.first && p.turns === 1 && !s.rules.firstPlayerDraws;
    if (!skipDraw) {
        if (!p.deck.length) {
            if (s.rules.deckOut === 'territory') {
                if (!p.territory.length) { endGame(s, other(pi), 'deckout'); return; }
                emit(s, { t: 'deckempty', side: pi });
                breakTerritory(s, pi, 1, 'deckout');
                return;
            }
            deckOut(s);
            return;
        }
        drawCard(s, pi);
    }
}

function deckOut(s) {
    const a = s.players[0].territory.length, b = s.players[1].territory.length;
    endGame(s, a === b ? 'draw' : (a > b ? 0 : 1), 'deckout');
}

function endTurn(s, pi) {
    for (const u of s.players[pi].field) {
        if (u.stunTill != null && s.players[pi].turns >= u.stunTill) delete u.stunTill;
    }
    // 手札で上がっていたコストを、期限が来たら元に戻す
    let back = 0;
    for (const c of s.players[pi].hand) if (c.cu && s.players[pi].turns >= c.cu.till) { delete c.cu; back++; }
    if (back) emit(s, { t: 'costUpEnd', side: pi, count: back });
    for (const u of s.players[pi].field.slice()) runTiming(s, u, 'ターン終了時');
    processDeaths(s);
    if (s.winner !== null) return;
    emit(s, { t: 'endturn', side: pi });
    const p = s.players[pi];
    if (p.extraTurns > 0) {
        p.extraTurns--;
        emit(s, { t: 'extraturn', side: pi });
        startTurn(s, pi);
        return;
    }
    startTurn(s, other(pi));
}

// ------------------------------------------------------------
// シールド
// ------------------------------------------------------------

/** シールドを n 枚手札へ。トリガー持ちは割り込みの選択を積む */
function breakTerritory(s, pi, n, cause) {
    const p = s.players[pi];
    for (let k = 0; k < n; k++) {
        if (!p.territory.length) return;
        const id = p.territory.shift();
        const d = def(s, id);
        const tobidasu = d.keywords.includes('トリガー');
        // トリガーのカードは手札があふれていても出すかどうか選べるように、先に手札へ入れる
        if (tobidasu) {
            const card = { uid: s.seq++, id };
            p.hand.push(card);
            emit(s, { t: 'territory', side: pi, id, uid: card.uid, cause, left: p.territory.length, secret: true });
            s.pending.push({ side: pi, type: 'tobidasu', uid: card.uid });
        } else {
            const card = addToHand(s, pi, id, 'territory');
            emit(s, { t: 'territory', side: pi, id, uid: card ? card.uid : null, cause, left: p.territory.length, secret: true });
        }
    }
}

// ------------------------------------------------------------
// 効果
// ------------------------------------------------------------

function candidates(s, ctxSide, sel, selfUid) {
    let list = [];
    if (sel.side === 'me' || sel.side === 'any') list.push(...s.players[ctxSide].field);
    if (sel.side === 'opp' || sel.side === 'any') list.push(...s.players[other(ctxSide)].field);
    if (sel.exSelf) list = list.filter(u => u.uid !== selfUid);
    if (sel.kw) list = list.filter(u => sel.kw.every(k => hasKw(u, k))); // 「守護を持つ人」など
    // 潜伏: 相手の効果で「選ぶ」ときは選べない（ランダムや全員には当たる）
    if (sel.mode === 'choose') list = list.filter(u => u.owner === ctxSide || !hasKw(u, '潜伏'));
    list = list.filter(u => hpLeft(u) > 0);
    // 「攻撃力最大の人から」: その中で攻撃力がいちばん高い人たちだけ
    if (sel.maxAtk && list.length) { const top = Math.max(...list.map(u => u.atk)); list = list.filter(u => u.atk === top); }
    return list;
}

/** そのカードの X。カードに「X＝この試合で自分の場に出たタイプ〇〇の人の数」があればそれ、なければこのターンに使ったカードの枚数（最低1） */
function xValue(s, ctx) {
    const d = ctx.cardId ? def(s, ctx.cardId) : null;
    if (d && d.xDef && d.xDef.kind === 'played') return (s.players[ctx.side].fieldLog || []).filter(id => (def(s, id).tribes || []).includes(d.xDef.match)).length;
    if (d && d.xDef && d.xDef.kind === 'field') return s.players.reduce((n, p) => n + p.field.filter(u => hpLeft(u) > 0).length, 0); // 今両方の場にいる人の数
    if (d && d.xDef && d.xDef.kind === 'chosenHp') {
        // 選んだ人の今の体力（その前の効果で増えた分も入る）。選んだ人がもういなければ 0
        const t = Array.isArray(ctx.target) ? ctx.target[0] : ctx.target;
        const u = t == null ? null : findUnit(s, t);
        return u ? Math.max(0, hpLeft(u)) : 0;
    }
    return Math.max(1, s.players[ctx.side].played || 0);
}

/** そのカード（「選択」なら choice 番目）の選ぶ対象 */
function targetSel(d, choice) {
    if (!d.modes) return d.target;
    return d.modes[choice] ? d.modes[choice].target : null;
}

/** そのカードの選ぶ対象として選べるユニット uid の一覧。選ぶ対象が無いカードは null */
function validTargets(s, side, cardId, selfUid = null, choice = null) {
    const sel = targetSel(def(s, cardId), choice);
    if (!sel) return null;
    // 手札の1枚: 使うカード自身（selfUid）は選べない
    if (sel.mode === 'handChoose') return s.players[side].hand.filter(c => c.uid !== selfUid).map(c => c.uid);
    return candidates(s, side, sel, selfUid).map(u => u.uid);
}

function resolveTargets(s, ctx, sel) {
    switch (sel.mode) {
        case 'self': {
            const u = findUnit(s, ctx.selfUid);
            return u && hpLeft(u) > 0 ? [u] : [];
        }
        case 'summoned':
            return (ctx.summoned || []).filter(u => findUnit(s, u.uid) && hpLeft(u) > 0);
        case 'choose': {
            // 選んだ対象は1体なら uid、2体以上なら uid の配列
            const want = ctx.target == null ? [] : (Array.isArray(ctx.target) ? ctx.target : [ctx.target]);
            return candidates(s, ctx.side, sel, ctx.selfUid).filter(u => want.includes(u.uid)).slice(0, sel.n || 1);
        }
        case 'random': {
            const list = candidates(s, ctx.side, sel, ctx.selfUid);
            const out = [];
            for (let i = 0; i < (sel.n || 1) && list.length; i++) out.push(list.splice(Math.floor(s.rng() * list.length), 1)[0]);
            return out;
        }
        case 'all':
            return candidates(s, ctx.side, sel, ctx.selfUid);
    }
    return [];
}

function damage(s, u, n, src) {
    if (n <= 0) return;
    u.dmg += n;
    emit(s, { t: 'damage', uid: u.uid, n, hp: hpLeft(u), src });
}

const CREATES = new Set(['summon', 'addHand', 'reviveSelf', 'release', 'copySelf', 'searchHand']);

function runEffect(s, ctx, eff) {
    ctx = { ...ctx, summoned: ctx.it ? [ctx.it] : [], added: [] }; // 「出した人」「それ」はその効果の中で出した人・加えたカードだけ（味方登場時は出てきた人）
    emit(s, { t: 'effect', side: ctx.side, id: ctx.cardId, uid: ctx.selfUid, name: eff.name, timing: eff.timing });
    const actions = eff.modes ? (eff.modes[ctx.choice] || eff.modes[0]).actions : eff.actions;
    for (const a of actions) {
        // 「それ」は直前に出した人・加えたカード。新しく出す・加える効果が来たら、前のぶんは忘れる
        if (CREATES.has(a.op === 'ifX' ? a.inner.op : a.op)) { ctx.summoned.length = 0; ctx.added.length = 0; }
        // 「〜をN回」「〜をX回」。X はこのターンに使ったカードの枚数（使ったそのカードも含む）
        const times = a.repeat === 'X' ? xValue(s, ctx) : (a.repeat || 1);
        for (let r = 0; r < times; r++) runAction(s, ctx, a);
    }
}

function runAction(s, ctx, a) {
    {
        if (s.winner !== null) return;
        const p = s.players[ctx.side];
        switch (a.op) {
            case 'draw': for (let i = 0; i < a.n; i++) drawCard(s, ctx.side, 'effect'); break;
            case 'mana': p.mana += a.n; emit(s, { t: 'mana', side: ctx.side, mana: p.mana }); break;
            case 'addTerritory':
                for (let i = 0; i < a.n && p.deck.length; i++) p.territory.push(p.deck.shift());
                emit(s, { t: 'addTerritory', side: ctx.side, count: p.territory.length });
                break;
            case 'breakOpp': breakTerritory(s, other(ctx.side), a.n, 'effect'); break;
            case 'selfBreak': breakTerritory(s, ctx.side, a.n, 'effect'); break; // 自分のシールドを手札に（トリガーは使っても使わなくてもいい）
            case 'exileOpp': {
                // 相手の手札からランダムに除外する。何が消えたかは両方に見せる
                const foe = s.players[other(ctx.side)];
                for (let i = 0; i < a.n && foe.hand.length; i++) {
                    const k = Math.floor(s.rng() * foe.hand.length);
                    const [card] = foe.hand.splice(k, 1);
                    foe.exile.push(card.id);
                    emit(s, { t: 'exile', side: other(ctx.side), id: card.id, uid: card.uid });
                }
                break;
            }
            case 'castTop': {
                // 山札の一番上をめくって、人なら出す・術なら使う（どちらもタダ）。対象や選択は本人が選ぶ
                if (!p.deck.length) break;
                const card = { uid: s.seq++, id: p.deck.shift() };
                deckBuffTo(s, p, card);
                p.hand.push(card);
                emit(s, { t: 'reveal', side: ctx.side, id: card.id, uid: card.uid });
                s.pending.push({ side: ctx.side, type: 'tobidasu', uid: card.uid, forced: true, source: 'castTop' });
                break;
            }
            case 'ifX':
                if (xValue(s, ctx) >= a.min) runAction(s, ctx, a.inner);
                break;
            case 'addHand':
                for (let i = 0; i < a.n && a.tokenId; i++) {
                    const card = addToHand(s, ctx.side, a.tokenId, 'effect');
                    // デッキのカードの写しを作ったら数えておく（枚数の点検用。写しも倒れたら捨て札に行く）
                    if (def(s, a.tokenId).inDeck) p.created = (p.created || 0) + 1;
                    if (card) { (ctx.added = ctx.added || []).push(card); emit(s, { t: 'addHand', side: ctx.side, id: a.tokenId, uid: card.uid }); }
                }
                break;
            case 'reviveSelf': {
                // ラストワード: 倒れたこの人の写しを場に出す。倒れた方は捨て札に残り、写しも倒れたら捨て札に入る（捨て札は2枚増える）
                // 倒れたのが効果で出た写し（倒れたら消える方）なら、出すのもそうする
                if (p.field.length >= s.rules.fieldMax || !ctx.cardId) break;
                const u = makeUnit(s, ctx.side, ctx.cardId);
                if (ctx.selfToken) u.token = true;
                else p.created = (p.created || 0) + 1; // デッキのカードの写しを作った（枚数の点検用）
                p.field.push(u);
                noteEntered(s, p, u);
                (ctx.summoned = ctx.summoned || []).push(u);
                emit(s, { t: 'summon', side: ctx.side, unit: { ...u }, revive: true });
                allyEntered(s, p, u);
                break;
            }
            case 'loseLastWord':
                for (const u of ctx.summoned || []) { u.noLastWord = true; emit(s, { t: 'grant', uid: u.uid, kw: 'ラストワード無し' }); }
                break;
            case 'grantLast':
                // 「それは〇〇を持つ」: この効果で手札に加えたカードと、出した人に
                for (const kw of a.kws || [a.kw]) {
                    for (const c of ctx.added || []) { c.kw = [...(c.kw || []), kw]; emit(s, { t: 'grantHand', side: ctx.side, uid: c.uid, kw }); }
                    for (const u of ctx.summoned || []) if (findUnit(s, u.uid) && !hasKw(u, kw)) { u.kw.push(kw); emit(s, { t: 'grant', uid: u.uid, kw }); }
                }
                break;
            case 'handToShield': {
                // 選んだ手札を、裏向きでシールドに足す（相手には何を置いたか見えない）
                const want = ctx.target == null ? [] : (Array.isArray(ctx.target) ? ctx.target : [ctx.target]);
                for (const uid of want) {
                    const i = p.hand.findIndex(c => c.uid === uid);
                    if (i < 0) continue;
                    const [card] = p.hand.splice(i, 1);
                    p.territory.push(card.id);
                    emit(s, { t: 'toShield', side: ctx.side, id: card.id, uid: card.uid, count: p.territory.length, secret: true });
                }
                break;
            }
            case 'release': {
                // 自分の捨て札から、コスト a.n 以下の人をコストの大きい順に1体出す（同じコストはランダム）。登場時は起きない
                if (p.field.length >= s.rules.fieldMax) break;
                const pool = p.grave.filter(id => def(s, id).type === '人' && def(s, id).inDeck && def(s, id).cost <= a.n);
                if (!pool.length) break;
                const top = Math.max(...pool.map(id => def(s, id).cost));
                const best = pool.filter(id => def(s, id).cost === top);
                const id = best[Math.floor(s.rng() * best.length)];
                p.grave.splice(p.grave.indexOf(id), 1);
                const u = makeUnit(s, ctx.side, id);
                p.field.push(u);
                noteEntered(s, p, u);
                (ctx.summoned = ctx.summoned || []).push(u);
                emit(s, { t: 'summon', side: ctx.side, unit: { ...u }, release: true });
                allyEntered(s, p, u);
                break;
            }
            case 'searchHand':
                // 山札から、そのタイプのカードをランダムに手札へ。引いたのと同じく相手には中身を見せない
                for (let k = 0; k < a.n; k++) {
                    const pool = p.deck.filter(id => (def(s, id).tribes || []).includes(a.tribe));
                    if (!pool.length) { emit(s, { t: 'searchMiss', side: ctx.side, tribe: a.tribe }); break; }
                    const id = pool[Math.floor(s.rng() * pool.length)];
                    p.deck.splice(p.deck.indexOf(id), 1);
                    const card = addToHand(s, ctx.side, id, 'deck');
                    deckBuffTo(s, p, card);
                    if (card) { (ctx.added = ctx.added || []).push(card); emit(s, { t: 'draw', side: ctx.side, id, uid: card.uid, secret: true, search: true }); }
                }
                break;
            case 'tutor': {
                // 自分の山札から、条件（コストN以下・キーワード）に合う人をランダムに出す。登場時は起きない
                for (let k = 0; k < a.n; k++) {
                    if (p.field.length >= s.rules.fieldMax) break;
                    const pool = p.deck.filter(id => {
                        const d = def(s, id);
                        return d.type === '人' && (a.maxCost == null || d.cost <= a.maxCost) && (!a.kw || d.keywords.includes(a.kw));
                    });
                    if (!pool.length) break;
                    const id = pool[Math.floor(s.rng() * pool.length)];
                    p.deck.splice(p.deck.indexOf(id), 1);
                    const u = makeUnit(s, ctx.side, id);
                    deckBuffTo(s, p, u);
                    p.field.push(u);
                    noteEntered(s, p, u);
                    (ctx.summoned = ctx.summoned || []).push(u);
                    emit(s, { t: 'summon', side: ctx.side, unit: { ...u }, tutor: true });
                    allyEntered(s, p, u);
                }
                break;
            }
            case 'oppCostUp': {
                // 今相手の手札にあるカード1枚ずつのコストを+N（2→3）。相手の次のターンが終わるまで（あとで引いたカードは上がらない）。
                // 相手のターン中（トリガー）に使ったら、そのターンの残りと、相手の次のターンが終わるまで
                const oi = other(ctx.side), o = s.players[oi];
                const till = o.turns + 1;
                for (const c of o.hand) c.cu = c.cu ? { n: c.cu.n + a.n, till: Math.max(c.cu.till, till) } : { n: a.n, till };
                emit(s, { t: 'costUp', side: oi, n: a.n, count: o.hand.length });
                break;
            }
            case 'extraTurn':
                // このターンが終わったら、もう一度自分のターン
                p.extraTurns = (p.extraTurns || 0) + 1;
                emit(s, { t: 'extraturnReady', side: ctx.side });
                break;
            case 'deckBuff':
                // 今山札にある人が育つ（山札から出たときに足す）。相手にも見える
                p.deckBuff = { atk: (p.deckBuff ? p.deckBuff.atk : 0) + a.atk, hp: (p.deckBuff ? p.deckBuff.hp : 0) + a.hp };
                emit(s, { t: 'deckBuff', side: ctx.side, atk: a.atk, hp: a.hp, total: { ...p.deckBuff } });
                break;
            case 'copySelf': {
                // 「これのコピーを出す」: 場にいるこの人と同じ攻撃・体力・能力の写し。写しの登場時は起きない。倒れたら消える
                const src = findUnit(s, ctx.selfUid);
                if (!src) break;
                for (let i = 0; i < (a.n || 1); i++) {
                    if (p.field.length >= s.rules.fieldMax) break;
                    const u = makeUnit(s, ctx.side, src.id);
                    u.atk = src.atk; u.hp = src.hp; u.kw = [...src.kw]; u.token = true;
                    p.field.push(u);
                    noteEntered(s, p, u);
                    (ctx.summoned = ctx.summoned || []).push(u);
                    emit(s, { t: 'summon', side: ctx.side, unit: { ...u } });
                    allyEntered(s, p, u);
                }
                break;
            }
            case 'summon':
                for (let i = 0; i < a.n; i++) {
                    if (!a.tokenId || p.field.length >= s.rules.fieldMax) break;
                    const u = makeUnit(s, ctx.side, a.tokenId);
                    u.token = true; // 効果で出した人は、デッキのカードの写しでも、倒れたら消える
                    p.field.push(u);
                    noteEntered(s, p, u);
                    (ctx.summoned = ctx.summoned || []).push(u);
                    emit(s, { t: 'summon', side: ctx.side, unit: { ...u } });
                    allyEntered(s, p, u);
                }
                break;
            default: {
                const targets = resolveTargets(s, ctx, a.sel);
                const dmgN = a.n === 'X' ? xValue(s, ctx) : a.n; // 「X ダメージ」の X は、ダメージを与える前に1回だけ数える
                for (const u of targets) {
                    switch (a.op) {
                        case 'damage': damage(s, u, dmgN, ctx.selfUid ?? 'spell'); break;
                        case 'destroy': u.destroyed = true; emit(s, { t: 'mark', uid: u.uid }); break;
                        case 'vanish': u.destroyed = true; u.vanished = true; emit(s, { t: 'mark', uid: u.uid }); break; // 消滅: ラストワードは起きず、捨て札にも行かない
                        case 'heal': {
                            const n = Math.min(u.dmg, a.n);
                            u.dmg -= n;
                            emit(s, { t: 'heal', uid: u.uid, n, hp: hpLeft(u) });
                            break;
                        }
                        case 'buff':
                            u.atk = Math.max(0, u.atk + a.atk);
                            u.hp += a.hp;
                            emit(s, { t: 'buff', uid: u.uid, atk: u.atk, hp: hpLeft(u), da: a.atk, dh: a.hp });
                            break;
                        case 'stun': {
                            // 持ち主の次のターンが終わるまで攻撃できない（持ち主のターン中にかけたら、そのターンの終わりまで）
                            const owner = s.players[u.owner];
                            u.stunTill = owner.turns + (s.active === u.owner ? 0 : 1);
                            emit(s, { t: 'stun', uid: u.uid });
                            break;
                        }
                        case 'grantLW':
                            // 効果で付けるラストワード（分身）。倒れたときに processDeaths で起きる
                            u.extraLW = [...(u.extraLW || []), a.lw];
                            emit(s, { t: 'grant', uid: u.uid, kw: '分身' });
                            break;
                        case 'grant':
                            for (const kw of a.kws || [a.kw]) {
                                if (!hasKw(u, kw)) u.kw.push(kw);
                                emit(s, { t: 'grant', uid: u.uid, kw });
                            }
                            break;
                        case 'bounce': {
                            const owner = s.players[u.owner];
                            owner.field = owner.field.filter(x => x.uid !== u.uid);
                            emit(s, { t: 'bounce', uid: u.uid, side: u.owner });
                            // 効果で出た人（〇〇の写しなど）も手札に戻る。戻ったらふつうのカード（枚数の点検用に数えておく）
                            if (u.token && def(s, u.id).inDeck) owner.created = (owner.created || 0) + 1;
                            addToHand(s, u.owner, u.id, 'bounce');
                            break;
                        }
                    }
                }
            }
        }
    }
}

function runTiming(s, unit, timing, target = null, choice = null) {
    const d = def(s, unit.id);
    if (timing === '退場時' && unit.noLastWord) return; // ラストワードを失った人
    for (const eff of d.effects) {
        if (eff.timing !== timing) continue;
        runEffect(s, { side: unit.owner, selfUid: unit.uid, cardId: unit.id, selfToken: !!unit.token, target, choice }, eff);
    }
}

/** 自分の人が倒れた: 手札の「手札で働く：自分の人が破壊されたとき」を起こす（手札のその札が育つ。相手には見せない） */
function handAllyDied(s, u) {
    const p = s.players[u.owner];
    for (const c of p.hand) {
        for (const eff of def(s, c.id).effects) {
            if (eff.timing !== '手札味方破壊時') continue;
            for (const a of eff.actions) {
                if (a.op !== 'handBuff') continue;
                c.ba = (c.ba || 0) + a.atk; c.bh = (c.bh || 0) + a.hp;
                emit(s, { t: 'buffHand', side: u.owner, uid: c.uid, id: c.id, atk: a.atk, hp: a.hp, secret: true });
            }
        }
    }
}

/** 体力0以下・破壊印のついた人を場から除く。退場時の連鎖が尽きるまで回す */
function processDeaths(s) {
    for (let guard = 0; guard < 50; guard++) {
        const dead = [];
        for (const pi of [s.active, other(s.active)]) {
            for (const u of s.players[pi].field) if (hpLeft(u) <= 0 || u.destroyed) dead.push(u);
        }
        if (!dead.length) return;
        for (const u of dead) {
            const p = s.players[u.owner];
            p.field = p.field.filter(x => x.uid !== u.uid);
            // 消滅した人は捨て札でなく除外へ（効果で出た人はそのまま消える）
            if (!u.token) (u.vanished ? (p.exile = p.exile || []) : p.grave).push(u.id);
            emit(s, { t: 'destroy', uid: u.uid, side: u.owner, combat: !!u.combat, vanish: !!u.vanished });
        }
        for (const u of dead) {
            if (u.combat && s.rules.battleDeathBreaks) breakTerritory(s, u.owner, 1, 'battle');
            if (!u.vanished) runTiming(s, u, '退場時');
            if (!u.vanished) handAllyDied(s, u);
            // 効果で付いたラストワード（分身）: 同じカードの写しを1体出す。写しは分身を持たない
            if (!u.vanished && !u.noLastWord && u.extraLW) {
                for (const lw of u.extraLW) {
                    if (lw === 'reviveSelf') runEffect(s, { side: u.owner, selfUid: u.uid, cardId: u.id, selfToken: !!u.token }, { name: '分身', timing: '退場時', actions: [{ op: 'reviveSelf' }] });
                }
            }
            if (s.winner !== null) return;
        }
    }
}

// ------------------------------------------------------------
// 行動
// ------------------------------------------------------------

function canAttack(u, toFace) {
    if (hasKw(u, '攻撃できない')) return false;
    if (u.atk <= 0) return false;
    if (u.attacks >= (hasKw(u, '2回攻撃') ? 2 : 1)) return false;
    if (!u.sick) return true;
    if (hasKw(u, '疾走')) return true;
    if (hasKw(u, '突進') && !toFace) return true;
    return false;
}

/** その人が今攻撃できる先。'face' は直接攻撃 */
function attackTargets(s, u) {
    if (u.stunTill != null) return [];
    const enemy = s.players[other(u.owner)];
    // 威圧持ちは人からは攻撃されない（守護も持っていたら威圧が優先で、壁にならない）
    const open = enemy.field.filter(x => !hasKw(x, '威圧') && !hasKw(x, '潜伏')); // 潜伏の人は攻撃されない
    if (!open.length) return canAttack(u, true) ? ['face'] : [];
    if (!canAttack(u, false)) return [];
    const guards = hasKw(u, '守護無視') ? [] : open.filter(x => hasKw(x, '守護'));
    const list = (guards.length ? guards : open).map(x => x.uid);
    if (s.rules.directAttack === 'anytime' && !guards.length && canAttack(u, true)) list.push('face');
    return list;
}

function playCard(s, pi, card, target, free, choice = null) {
    const p = s.players[pi];
    const d = def(s, card.id);
    const enh = free ? 0 : enhanceCost(s, p, card);
    p.hand = p.hand.filter(c => c.uid !== card.uid);
    if (!free) p.mana -= enh || costOf(s, card);
    p.played = (p.played || 0) + 1;
    s.history.push(card.id);
    if (d.type === '人') {
        const u = makeUnit(s, pi, card.id, card.uid);
        for (const k of card.kw || []) if (!hasKw(u, k)) u.kw.push(k); // 手札で付いた能力
        u.atk += card.ba || 0; u.hp += card.bh || 0; // 手札で育ったぶん
        p.field.push(u);
        noteEntered(s, p, u);
        emit(s, { t: 'play', side: pi, id: card.id, uid: card.uid, free: !!free, enh: !!enh, unit: { ...u } });
        allyEntered(s, p, u);
        if (enh) {
            for (const eff of d.enhance.effects) if (eff.timing === '登場時') runEffect(s, { side: pi, selfUid: u.uid, cardId: u.id, selfToken: !!u.token, target, choice }, eff);
        } else runTiming(s, u, '登場時', target, choice);
    } else {
        emit(s, { t: 'play', side: pi, id: card.id, uid: card.uid, free: !!free, enh: !!enh });
        for (const eff of (enh ? d.enhance.effects : d.effects)) runEffect(s, { side: pi, selfUid: null, cardId: card.id, target, choice }, eff);
        p.grave.push(card.id);
    }
    processDeaths(s);
}

/** 手札のカードが今出せるか。出せないなら理由 */
function playProblem(s, pi, card, target, free, choice = null) {
    const p = s.players[pi];
    const d = def(s, card.id);
    if (!free && costOf(s, card) > p.mana) return 'マナが足りない';
    if (d.type === '人' && p.field.length >= s.rules.fieldMax) return '場がいっぱい';
    if (d.modes && !(Number.isInteger(choice) && choice >= 0 && choice < d.modes.length)) return 'どれか選んで';
    const sel = targetSel(d, choice);
    if (sel) {
        // 人は出したあと自分も場にいるので、自分を除いた候補で判定する
        const list = validTargets(s, pi, card.id, card.uid, choice);
        if (d.type === '術' && !list.length && sel.mode !== 'handChoose') return '対象がいない';
        // 2体以上選ぶカードは、候補が足りなければいるだけ選ぶ
        const need = Math.min(sel.n || 1, list.length);
        const picked = target == null ? [] : (Array.isArray(target) ? target : [target]);
        if (picked.length !== need) return need > 1 ? `対象を${need}体選んで` : '対象を選んで';
        if (new Set(picked).size !== picked.length) return '同じ人は2回選べない';
        if (picked.some(t => !list.includes(t))) return 'その対象は選べない';
    }
    return null;
}

function attack(s, pi, u, target) {
    const enemyIdx = other(pi);
    const enemy = s.players[enemyIdx];
    u.attacks++;
    emit(s, { t: 'attack', side: pi, uid: u.uid, target });
    runTiming(s, u, '攻撃時');
    processDeaths(s);
    if (s.winner !== null) return;
    if (!findUnit(s, u.uid)) return; // 攻撃時の効果で自分が倒れた

    // 潜伏: 攻撃してダメージを与えたら解ける（直接攻撃でシールドを割ったときも）
    const unhide = () => {
        if (u.atk > 0 && hasKw(u, '潜伏')) { u.kw = u.kw.filter(k => k !== '潜伏'); emit(s, { t: 'lose', uid: u.uid, kw: '潜伏' }); }
    };
    if (target === 'face') {
        unhide();
        if (!enemy.territory.length) { endGame(s, pi, 'direct'); return; }
        breakTerritory(s, enemyIdx, 1, 'direct');
        return;
    }
    const t = findUnit(s, target);
    if (!t || hpLeft(t) <= 0) return; // 攻撃時の効果で先に倒れた
    t.combat = true; u.combat = true;
    const ua = u.atk, ta = t.atk;
    unhide();
    damage(s, t, ua, u.uid);
    damage(s, u, ta, t.uid);
    if (ua > 0 && hasKw(u, '必殺')) t.destroyed = true;
    if (ta > 0 && hasKw(t, '必殺')) u.destroyed = true;
    processDeaths(s);
    delete t.combat; delete u.combat;
}

/**
 * プレイヤー pi の行動を適用する。
 * action: { type:'play', uid, target } | { type:'attack', uid, target } | { type:'end' }
 *       | { type:'tobidasu', play:boolean, target } | { type:'surrender' }
 * 戻り値: { ok, error, events }
 */
/** 選択待ちのカードが手札から消えていたら、その選択待ちは捨てる */
function dropStalePending(s) {
    s.pending = s.pending.filter(pd => s.players[pd.side].hand.some(c => c.uid === pd.uid));
}

function apply(s, pi, action) {
    const r = applyInner(s, pi, action);
    if (r.ok) applyUpgrades(s);
    dropStalePending(s);
    return r;
}

/** 手札のカードが条件を満たしたら、別のカードに変える（例: 自分の場に出た人が10体以上で「超〜」に） */
function applyUpgrades(s) {
    s.players.forEach((p, pi) => {
        for (const c of p.hand) {
            const d = def(s, c.id);
            if (!d.upgrade || !d.upgrade.toId) continue;
            if (d.upgrade.kind === 'myEntered' && (p.entered || 0) >= d.upgrade.n) {
                const from = c.id;
                c.id = d.upgrade.toId;
                c.up = true; // 条件を満たして変わった（画面で光らせる）
                // デッキのカードがデッキ外のカードに変わったら、枚数の点検用に数えておく
                if (d.inDeck && !def(s, c.id).inDeck) p.created = (p.created || 0) - 1;
                emit(s, { t: 'upgrade', side: pi, uid: c.uid, id: c.id, from, secret: true });
            }
        }
    });
}

function applyInner(s, pi, action) {
    s.events = [];
    const fail = error => ({ ok: false, error, events: [] });
    if (!action || typeof action !== 'object') return fail('行動が変');
    if (action.type === 'surrender') {
        if (s.winner !== null) return fail('もう終わってる');
        endGame(s, other(pi), 'surrender');
        return { ok: true, events: s.events };
    }
    if (s.winner !== null) return fail('もう終わってる');

    if (s.pending.length) {
        const pd = s.pending[0];
        if (pd.side !== pi || action.type !== 'tobidasu') return fail('相手の選択待ち');
        const p = s.players[pi];
        const card = p.hand.find(c => c.uid === pd.uid);
        s.pending.shift();
        if (card && action.play) {
            const problem = playProblem(s, pi, card, action.target ?? null, true, action.choice ?? null);
            if (problem) { s.pending.unshift(pd); return fail(problem); }
            emit(s, { t: 'tobidasu', side: pi, id: card.id, source: pd.source || 'trigger' });
            playCard(s, pi, card, action.target ?? null, true, action.choice ?? null);
        } else if (card && pd.forced && freePlayable(s, pi, card)) {
            s.pending.unshift(pd);
            return fail('このカードは必ず使う');
        } else if (card && p.hand.length > s.rules.handMax) {
            // 出さないなら手札の上限を守る
            p.hand = p.hand.filter(c => c.uid !== card.uid);
            p.grave.push(card.id);
            emit(s, { t: 'burn', side: pi, id: card.id, from: 'territory' });
        }
        return { ok: true, events: s.events };
    }

    if (s.active !== pi) return fail('相手のターン');
    const p = s.players[pi];
    switch (action.type) {
        case 'play': {
            const card = p.hand.find(c => c.uid === action.uid);
            if (!card) return fail('そのカードは手札に無い');
            const problem = playProblem(s, pi, card, action.target ?? null, false, action.choice ?? null);
            if (problem) return fail(problem);
            playCard(s, pi, card, action.target ?? null, false, action.choice ?? null);
            break;
        }
        case 'attack': {
            const u = p.field.find(x => x.uid === action.uid);
            if (!u) return fail('その人は場にいない');
            if (!attackTargets(s, u).includes(action.target)) return fail('そこには攻撃できない');
            attack(s, pi, u, action.target);
            break;
        }
        case 'end':
            endTurn(s, pi);
            break;
        default:
            return fail('知らない行動');
    }
    return { ok: true, events: s.events };
}

// ------------------------------------------------------------
// 画面向けの見え方（相手の手札・シールド・山札は隠す）
// ------------------------------------------------------------

/**
 * その人が攻撃できるか。持ち主のターンなら今、そうでなければ「持ち主の次のターンの始め」に。
 * 'face' = 相手に直接攻撃できる / 'unit' = 相手の人にだけ攻撃できる / 'none' = 攻撃できない
 */
function attackPotential(s, u) {
    if (s.winner !== null) return 'none';
    let v = u;
    if (s.active !== u.owner) {
        const owner = s.players[u.owner];
        // 攻撃不能が持ち主の次のターンまで続くなら、そのターンは殴れない
        if (u.stunTill != null && owner.turns + 1 <= u.stunTill) return 'none';
        v = { ...u, sick: false, attacks: 0, stunTill: null };
    }
    const t = attackTargets(s, v);
    if (!t.length) return 'none';
    return t.includes('face') ? 'face' : 'unit';
}

function unitView(u, s) {
    return { uid: u.uid, id: u.id, atk: u.atk, hp: u.hp, dmg: u.dmg, kw: u.kw.slice(), sick: u.sick, attacks: u.attacks, token: u.token, stun: u.stunTill != null, noLW: !!u.noLastWord, clone: (u.extraLW || []).length, can: attackPotential(s, u) };
}

function viewFor(s, me) {
    const view = {
        me, active: s.active, turn: s.turn, first: s.first, history: (s.history || []).slice(),
        winner: s.winner, endReason: s.endReason,
        players: s.players.map((p, i) => ({
            name: p.name,
            territory: p.territory.length,
            deck: p.deck.length,
            deckBuff: p.deckBuff || null,
            grave: p.grave.slice(),
            exile: (p.exile || []).slice(),
            hand: i === me ? p.hand.map(c => ({ uid: c.uid, id: c.id, kw: c.kw || [], up: !!c.up, cu: c.cu ? c.cu.n : 0, enh: i === s.active ? enhanceCost(s, p, c) : 0, ba: c.ba || 0, bh: c.bh || 0 })) : p.hand.length,
            field: p.field.map(u => unitView(u, s)),
            mana: p.mana, maxMana: p.maxMana, played: p.played || 0, entered: p.entered || 0, costUp: handCostUp(p), fieldLog: (p.fieldLog || []).slice(),
        })),
        pending: null,
        hints: null,
    };
    const pending = s.pending.filter(pd => s.players[pd.side].hand.some(c => c.uid === pd.uid));
    if (pending.length) {
        const pd = pending[0];
        if (pd.side === me) {
            const card = s.players[me].hand.find(c => c.uid === pd.uid);
            const d = def(s, card.id);
            const base = { type: 'tobidasu', uid: pd.uid, id: card.id, forced: !!pd.forced, source: pd.source || 'trigger', canPlay: freePlayable(s, me, card) };
            if (d.modes) view.pending = { ...base, targets: null, modes: modeHints(s, me, card, true) };
            else view.pending = { ...base, targets: validTargets(s, me, card.id, card.uid) };
        } else view.pending = { type: 'wait' };
    }
    if (s.winner === null && !pending.length && s.active === me) {
        const p = s.players[me];
        const hints = { play: {}, attack: {} };
        for (const c of p.hand) {
            const d = def(s, c.id);
            if (costOf(s, c) > p.mana) continue;
            if (d.type === '人' && p.field.length >= s.rules.fieldMax) continue;
            if (d.modes) {
                const modes = modeHints(s, me, c, false);
                if (modes.some(m => m.ok)) hints.play[c.uid] = { modes };
                continue;
            }
            const t = validTargets(s, me, c.id, c.uid);
            if (d.type === '術' && t && !t.length && !(d.target && d.target.mode === 'handChoose')) continue;
            hints.play[c.uid] = t; // null = 対象なし, [] = 対象がいないまま出す
        }
        for (const u of p.field) {
            const t = attackTargets(s, u);
            if (t.length) hints.attack[u.uid] = t;
        }
        view.hints = hints;
    }
    return view;
}

/** タダで出せる（使える）か。人なら場の空き、術なら対象がいるか、選択ならどれか1つが使えるか */
function freePlayable(s, pi, card) {
    const d = def(s, card.id);
    if (d.modes) return modeHints(s, pi, card, true).some(m => m.ok);
    if (d.type === '人') return s.players[pi].field.length < s.rules.fieldMax;
    const t = validTargets(s, pi, card.id, card.uid);
    return !t || t.length > 0 || (d.target && d.target.mode === 'handChoose');
}

/** 「選択」のカードの、それぞれの選び方で選べる対象と、今選べるか */
function modeHints(s, me, card, free) {
    const d = def(s, card.id);
    return d.modes.map((m, i) => {
        const targets = validTargets(s, me, card.id, card.uid, i);
        // 2体以上選ぶ選び方は、候補から必要な数だけ渡して確かめる（1体だけ渡すと「2体選んで」で弾かれていた）
        const sel = targetSel(d, i), n = (sel && sel.n) || 1;
        const sample = targets && targets.length ? (n > 1 ? targets.slice(0, n) : targets[0]) : null;
        const ok = !playProblem(s, me, card, sample, free, i);
        return { targets, ok };
    });
}

/** その座席に見せてよい形にイベントを削る */
function eventsFor(events, me) {
    // 相手の手札の札が育ったことは、あったことごと見せない
    return events.filter(e => !(e.t === 'buffHand' && e.side !== me)).map(e => {
        if (e.secret && e.side !== me) {
            const { id, uid, from, ...rest } = e;
            return rest;
        }
        return e;
    });
}

const API = {
    RULES, createGame, apply, viewFor, eventsFor, breakTerritory,
    attackTargets, validTargets, playProblem, canAttack, hpLeft, other, findUnit, mulberry32,
};
if (typeof window === 'undefined') module.exports = API; else window.MiuchiEngine = API;
})();
