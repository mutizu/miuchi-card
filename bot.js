// bot.js — CPU。出せる行動をためしに打ってみて、盤面がいちばん良くなるものを選ぶ
// 強さは3段階: かんたん（揺らぎとでたらめ）、ふつう（1手読み）、バカ強い（ターン全体＋相手の殴り返しまで読む）
//
// 見ているのは自分の手札と、場・枚数などの公開情報だけ。
// 試し打ちの中で山札から引くことはあるが、評価には枚数しか使わないので相手の情報は覗いていない。

(function () {
'use strict';
const E = typeof window === 'undefined' ? require('./engine') : window.MiuchiEngine;

function cloneState(s) {
    return {
        ...s,
        rng: E.mulberry32((s.rng() * 4294967296) >>> 0),
        events: [],
        pending: s.pending.map(p => ({ ...p })),
        history: (s.history || []).slice(),
        players: s.players.map(p => ({
            ...p,
            deck: p.deck.slice(),
            hand: p.hand.map(c => ({ ...c })),
            field: p.field.map(u => ({ ...u, kw: u.kw.slice() })),
            territory: p.territory.slice(),
            grave: p.grave.slice(),
            exile: (p.exile || []).slice(),
            fieldLog: (p.fieldLog || []).slice(),
        })),
    };
}

function unitValue(u) {
    let v = u.atk + E.hpLeft(u);
    if (u.kw.includes('守護')) v += 1;
    if (u.kw.includes('必殺')) v += 2;
    if (u.kw.includes('2回攻撃')) v += u.atk;
    if (u.stunTill != null) v -= u.atk * 0.8; // しばらく殴ってこない
    if (u.extraLW && u.extraLW.length) v += (u.atk + u.hp) * 0.6; // 分身: 倒れてももう1体出てくる
    return v;
}

// シールドは命でもあり手札の元でもある。少なくなるほど1枚が重い
// シールド1枚の重さ。2だと人を倒す方ばかり選んで盤面が詰まり、山札切れで決着していた。
// 5にするとデュエマの遊び方に近く、シールドを割りに行く（試験用に SHIELD_W で変えられる）
const SHIELD_W = typeof process !== 'undefined' && process.env && process.env.SHIELD_W ? +process.env.SHIELD_W : 5;
function territoryValue(n) {
    if (n <= 0) return -6;
    return n * SHIELD_W + (n <= 2 ? 3 - n : 0) * 2;
}

function evaluate(s, me) {
    if (s.winner === me) return 10000;
    if (s.winner !== null && s.winner !== 'draw') return -10000;
    if (s.winner === 'draw') return 0;
    let score = 0;
    for (let i = 0; i < 2; i++) {
        const p = s.players[i];
        const sign = i === me ? 1 : -1;
        let v = 0;
        for (const u of p.field) v += unitValue(u);
        v += p.hand.length * 1.2;
        v += territoryValue(p.territory.length);
        v += (p.extraTurns || 0) * 6; // 追加ターンは大きい
        score += sign * v;
    }
    return score;
}

/** そのカードの出し方（対象・「選択」のどれを選ぶか）を全部 */
function cardPlays(s, pi, card, free) {
    const d = s.cards[card.id];
    const out = [];
    const choices = d.modes ? d.modes.map((_, i) => i) : [null];
    for (const choice of choices) {
        const t = E.validTargets(s, pi, card.id, card.uid, choice);
        const extra = choice === null ? {} : { choice };
        const sel = d.modes ? d.modes[choice].target : d.target;
        const need = sel && t ? Math.min(sel.n || 1, t.length) : 0;
        if (need > 1) {
            // 2体以上選ぶ: 組み合わせを全部（場は5人までなので多くても数十通り）
            const combos = [];
            const walk = (start, acc) => {
                if (acc.length === need) { combos.push(acc.slice()); return; }
                for (let i = start; i < t.length; i++) { acc.push(t[i]); walk(i + 1, acc); acc.pop(); }
            };
            walk(0, []);
            for (const target of combos) if (!E.playProblem(s, pi, card, target, free, choice)) out.push({ target, ...extra });
        } else if (t && t.length) {
            for (const target of t) if (!E.playProblem(s, pi, card, target, free, choice)) out.push({ target, ...extra });
        } else if (!E.playProblem(s, pi, card, null, free, choice)) out.push({ ...extra });
    }
    return out;
}

function legalActions(s, pi) {
    const acts = [];
    if (s.pending.length) {
        const pd = s.pending[0];
        if (pd.side !== pi) return acts;
        const card = s.players[pi].hand.find(c => c.uid === pd.uid);
        const plays = card ? cardPlays(s, pi, card, true).map(a => ({ ...a, type: 'tobidasu', play: true })) : [];
        // 「必ず使う」ものは、使えるなら断れない
        if (!(pd.forced && plays.length)) acts.push({ type: 'tobidasu', play: false });
        acts.push(...plays);
        return acts;
    }
    if (s.active !== pi || s.winner !== null) return acts;
    const p = s.players[pi];
    for (const c of p.hand) for (const a of cardPlays(s, pi, c, false)) acts.push({ ...a, type: 'play', uid: c.uid });
    for (const u of p.field) for (const target of E.attackTargets(s, u)) acts.push({ type: 'attack', uid: u.uid, target });
    return acts;
}

/** ふつう: 1手読み。カードを出す手は、続けてもう1枚出した先まで見る */
function normalPick(s, pi, acts, isPending) {
    const base = evaluate(s, pi);
    let best = null, bestScore = isPending ? -Infinity : 0.01; // 良くならないならターンを終える
    for (const a of acts) {
        const c = cloneState(s);
        const r = E.apply(c, pi, a);
        if (!r.ok) continue;
        let score = evaluate(c, pi) - base;
        // 自分の選択待ち（山札から出たカードなど）が挟まったら、いちばん良い答え方をした先で測る
        if (c.pending.length && c.pending[0].side === pi && c.winner === null) {
            let bestP = -Infinity;
            for (const b of legalActions(c, pi)) {
                const c2 = cloneState(c);
                if (!E.apply(c2, pi, b).ok) continue;
                bestP = Math.max(bestP, evaluate(c2, pi) - base);
            }
            if (bestP > -Infinity) score = bestP;
        }
        // カードを出す手は、続けてもう1枚出した先まで見る（マナを増やすカードや、場を空けてから出す順番のため）
        if (a.type === 'play' && c.active === pi && !c.pending.length && c.winner === null) {
            for (const b of legalActions(c, pi)) {
                if (b.type !== 'play') continue;
                const c2 = cloneState(c);
                if (!E.apply(c2, pi, b).ok) continue;
                score = Math.max(score, evaluate(c2, pi) - base - 0.05);
            }
        }
        if (score > bestScore) { bestScore = score; best = a; }
    }
    if (best) return best;
    return isPending ? { type: 'tobidasu', play: false } : { type: 'end' };
}

/** かんたん: 1手だけ読み、点数に揺らぎを入れる。ときどき攻撃を見送り、4回に1回はでたらめに選ぶ */
function easyPick(s, pi, acts, isPending) {
    if (isPending) return Math.random() < 0.5 ? normalPick(s, pi, acts, isPending) : acts[Math.floor(Math.random() * acts.length)];
    if (Math.random() < 0.25) return acts[Math.floor(Math.random() * acts.length)];
    const base = evaluate(s, pi);
    let best = null, bestScore = 0.5;
    for (const a of acts) {
        if (a.type === 'attack' && Math.random() < 0.3) continue; // 殴り忘れ
        const c = cloneState(s);
        if (!E.apply(c, pi, a).ok) continue;
        const score = evaluate(c, pi) - base + (Math.random() - 0.5) * 5;
        if (score > bestScore) { bestScore = score; best = a; }
    }
    return best || { type: 'end' };
}

// ------------------------------------------------------------
// バカ強い: このターンにする行動の並びを広く探し（ビーム探索）、ターンを終えたあと
// 相手が「今場にいる人」で一番痛い殴り方をしてきた先まで見て、いちばん良い並びの最初の一手を選ぶ。
// 相手の手札は見ない（相手は手札を出さない想定）。
// ------------------------------------------------------------
const envNum = (k, d) => (typeof process !== 'undefined' && process.env && process.env[k] ? +process.env[k] : d);
const HARD_BEAM = envNum('HARD_BEAM', 5), HARD_DEPTH = envNum('HARD_DEPTH', 6);

/** 選択待ちが挟まったら、待っている側が「ふつう」の答え方で片付ける */
function settle(c) {
    for (let k = 0; k < 6 && c.pending.length && c.winner === null; k++) {
        const side = c.pending[0].side;
        const acts = legalActions(c, side);
        const a = acts.length ? normalPick(c, side, acts, true) : { type: 'tobidasu', play: false };
        if (!E.apply(c, side, a).ok && !E.apply(c, side, { type: 'tobidasu', play: false }).ok) break;
    }
    return c;
}

/** ターンを終えて、相手が「今場にいる人」で一番痛い殴り方をしてきたあとの点数（自分から見て）。
 *  相手の手札は見ないので、相手は手札を出さない想定。
 *  （相手の手札を山札と混ぜて配り直して丸ごと1ターン動かす読み方や、次の自分のターンまで読む読み方も試したが、
 *   どちらも「ふつう」への勝率が 57〜63% に下がった。殴り返しだけ読むのが 69% で一番強い） */
function afterOpponent(s, pi) {
    let c = cloneState(s);
    if (!E.apply(c, pi, { type: 'end' }).ok) return evaluate(s, pi);
    settle(c);
    const op = E.other(pi);
    for (let k = 0; k < 10 && c.winner === null && c.active === op; k++) {
        if (c.pending.length) { settle(c); continue; }
        let best = null, bestV = evaluate(c, op) + 0.01;
        for (const u of c.players[op].field) {
            for (const target of E.attackTargets(c, u)) {
                const c2 = cloneState(c);
                if (!E.apply(c2, op, { type: 'attack', uid: u.uid, target }).ok) continue;
                settle(c2);
                const v = evaluate(c2, op);
                if (v > bestV) { bestV = v; best = c2; }
            }
        }
        if (!best) break;
        c = best;
    }
    return evaluate(c, pi);
}

/** 盤面の見分け（並べ替えただけで同じになった盤面を2回調べない） */
function sig(c) {
    return c.players.map(p => [p.mana, p.hand.map(h => h.uid).join('.'), p.territory.length, p.field.map(u => `${u.uid}:${u.atk}/${u.hp}-${u.dmg}${u.attacks || 0}${u.kw.length}`).join('|')].join('/')).join('#');
}

function hardPick(s, pi, acts) {
    let bestFirst = { type: 'end' }, bestScore = afterOpponent(s, pi);
    let frontier = [{ c: s, first: null }];
    const seen = new Set([sig(s)]);
    for (let depth = 0; depth < HARD_DEPTH && frontier.length; depth++) {
        const cand = [];
        for (const node of frontier) {
            const list = depth === 0 ? acts : legalActions(node.c, pi);
            for (const a of list) {
                const c = cloneState(node.c);
                if (!E.apply(c, pi, a).ok) continue;
                settle(c);
                const first = node.first || a;
                if (c.winner === pi) return first; // 勝てる並びがあれば迷わず
                if (c.winner !== null || c.active !== pi) continue;
                const key = sig(c);
                if (seen.has(key)) continue;
                seen.add(key);
                cand.push({ c, first, quick: evaluate(c, pi) });
            }
        }
        cand.sort((x, y) => y.quick - x.quick);
        const top = cand.slice(0, HARD_BEAM * 2);
        for (const n of top) {
            n.score = afterOpponent(n.c, pi);
            if (n.score > bestScore + 0.01) { bestScore = n.score; bestFirst = n.first; }
        }
        top.sort((x, y) => y.score - x.score);
        frontier = top.slice(0, HARD_BEAM);
    }
    return bestFirst;
}

/** 次の一手。level: 'easy'（かんたん）| 'normal'（ふつう）| 'hard'（バカ強い）| 'random'（でたらめ。テスト用） */
function decide(s, pi, level = 'normal') {
    const acts = legalActions(s, pi);
    const isPending = s.pending.length > 0;
    if (!acts.length) return isPending ? null : (s.active === pi && s.winner === null ? { type: 'end' } : null);

    if (level === 'random') {
        if (!isPending && Math.random() < 0.15) return { type: 'end' };
        return acts[Math.floor(Math.random() * acts.length)];
    }
    if (level === 'easy') return easyPick(s, pi, acts, isPending);
    if (level === 'hard' && !isPending) return hardPick(s, pi, acts);
    return normalPick(s, pi, acts, isPending);
}

const API = { decide, legalActions, evaluate, cloneState };
if (typeof window === 'undefined') module.exports = API; else window.MiuchiBot = API;
})();
