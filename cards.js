// cards.js — cards.csv を読んで、エンジンが使える形にする
//
// カードの中身は全部 cards.csv が持つ。コードは触らずに CSV だけで調整できるようにしてある。
// 効果欄は日本語の決まった言い回しで書く（一覧は カードの書き方.md）。
// 読めない言い回しはエラーとして返し、そのカードはデッキから外す。

// Node（サーバー・試験）でもブラウザ（公開版）でも同じものを使う。ファイルを読むところだけ Node 専用。
(function () {
'use strict';
const IS_NODE = typeof window === 'undefined';
const fs = IS_NODE ? require('fs') : null;
const path = IS_NODE ? require('path') : null;

const CSV_PATH = IS_NODE ? path.join(__dirname, 'cards.csv') : null;
const PHOTO_DIR = IS_NODE ? path.join(__dirname, 'photos') : null;

const KEYWORDS = ['疾走', '突進', '守護', '守護無視', '必殺', '2回攻撃', 'トリガー', '攻撃できない', '威圧', '潜伏'];
const KEYWORD_HELP = {
    '疾走': '出したターンから、何にでも攻撃できる',
    '突進': '出したターンから、相手の人に攻撃できる（直接攻撃はできない）',
    '守護': 'これが場にいる間、相手は守護持ちの人にしか攻撃できない',
    '守護無視': '相手に守護持ちがいても、好きな人や相手に直接攻撃できる',
    '攻撃できない': 'この人は自分からは攻撃できない（攻撃されたら攻撃力ぶん殴り返す）',
    '必殺': '戦闘でダメージを与えた人を必ず倒す',
    '2回攻撃': '1ターンに2回攻撃できる',
    'トリガー': 'シールドから手札に入ったとき、タダで出せる（術ならタダで使える）',
    '分身': '（効果で付いたラストワード）倒れたとき、同じ名前のカードを1体場に出す。出た方は分身を持たない',
    '威圧': '相手の人はこの人を攻撃できない（術や効果は当たる。守護も持っていたら威圧が優先で、壁にならない）',
    '潜伏': '相手の効果で選ばれず、相手の人から攻撃されない（ランダムや全員に当たる効果は当たる。守護も持っていたら壁にならない）。攻撃してダメージを与えると潜伏が解ける',
};
// 「ラストワード」（倒れたとき）は中では '退場時' として扱う。CSV はどちらで書いても読める
const TIMINGS = ['登場時', 'ラストワード', '退場時', '攻撃時', 'ターン終了時', '味方登場時', '手札味方破壊時'];
// 「手札で働く：自分の人が破壊されたとき：〜」… 手札にある間、自分の人が倒れるたびに起きる（今は「これを+1/+1する」だけ）
const HAND_ALLY_DIE = /^手札で働く\s*[:、,]?\s*自分の(?:他の)?(?:人|フォロワー)が(?:破壊され|倒れ|やられ)(?:た|る)(?:とき|時|たび)(?:に)?(?:\s*[:、,]\s*|(?=これ|この))/;
// 「自分の他の人が場に出たとき：」… これが場にいる間、自分の場に他の人が出るたびに起きる。出た人が「それ」
const ALLY_ENTER = /^自分の(?:他の)?(?:人|フォロワー)が(?:場に)?出(?:た|る)(?:とき|時|たび)(?:に)?(?:\s*[:、,]\s*|(?=それ))/;

// 「対象」の言い回し。長いものから順に照合する（「人全員」が「相手の人全員」に先に当たらないように）
const SELECTORS = [
    ['ランダムな相手の人1体', { side: 'opp', mode: 'random' }],
    ['ランダムな自分の人1体', { side: 'me', mode: 'random' }],
    ['自分の他の人全員', { side: 'me', mode: 'all', exSelf: true }],
    ['自分の他の人1体', { side: 'me', mode: 'choose', exSelf: true }],
    ['相手の人全員', { side: 'opp', mode: 'all' }],
    ['自分の人全員', { side: 'me', mode: 'all' }],
    ['相手の人1体', { side: 'opp', mode: 'choose' }],
    ['自分の人1体', { side: 'me', mode: 'choose' }],
    ['他の人全員', { side: 'any', mode: 'all', exSelf: true }],
    ['人全員', { side: 'any', mode: 'all' }],
    ['場の全ての人', { side: 'any', mode: 'all' }],
    ['場の人全員', { side: 'any', mode: 'all' }],
    ['場にいる人全員', { side: 'any', mode: 'all' }],
    ['場にいる全ての人', { side: 'any', mode: 'all' }],
    ['全ての人', { side: 'any', mode: 'all' }],
    ['人1体', { side: 'any', mode: 'choose' }],
    ['この人', { side: 'me', mode: 'self' }],
    ['出した人', { side: 'me', mode: 'summoned' }], // 同じカードの効果の中で、直前に「〜を出す」で出した人
    ['それ', { side: 'me', mode: 'summoned' }],
].sort((a, b) => b[0].length - a[0].length);

// ------------------------------------------------------------
// CSV
// ------------------------------------------------------------

function parseCSV(text) {
    text = text.replace(/^﻿/, '');
    const rows = [];
    let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q) {
            if (c === '"') {
                if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
            } else cell += c;
        } else if (c === '"') q = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') i++;
            row.push(cell); rows.push(row); row = []; cell = '';
        } else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(c => c.trim() !== ''));
}

// 全角の数字・記号を半角に。Numbers や Excel で打つと混ざりやすい
function norm(s) {
    return String(s ?? '')
        .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
        .replace(/[＋]/g, '+')
        .replace(/[−－‐]/g, '-')
        .replace(/[／]/g, '/')
        .replace(/[：]/g, ':')
        .trim();
}

function num(s, def = 0) {
    const n = parseInt(norm(s), 10);
    return Number.isFinite(n) ? n : def;
}

// ------------------------------------------------------------
// 効果の言い回し
// ------------------------------------------------------------

function parseSelector(str) {
    // 「相手の場の攻撃力最大の人からランダム1体」… 相手の人のうち攻撃力がいちばん高い人たちから、ランダムに
    const mx = str.match(/^相手の(?:場の)?攻撃力(?:が)?(?:最大|一番高い|いちばん高い)の人(?:の中)?から(?:ランダム(?:に|な)?)?(\d+)(?:体|枚)/);
    if (mx) return { sel: { side: 'opp', mode: 'random', n: +mx[1] > 1 ? +mx[1] : undefined, maxAtk: true, phrase: mx[0] }, rest: str.slice(mx[0].length) };
    // 「自分の守護を持つ人1体」「ランダムな相手の必殺を持つ人1体」… キーワードを持つ人だけが対象
    const k = str.match(/^(ランダムな)?(相手の|自分の他の|自分の|他の)?([^をのに]+?)を持つ人(\d+)体/);
    if (k) {
        const kws = kwList(k[3]);
        if (kws) {
            const side = { '相手の': 'opp', '自分の他の': 'me', '自分の': 'me', '他の': 'any' }[k[2] || ''] || 'any';
            const exSelf = k[2] === '自分の他の' || k[2] === '他の';
            const n = +k[4];
            return { sel: { side, mode: k[1] ? 'random' : 'choose', n: n > 1 ? n : undefined, exSelf, kw: kws, phrase: k[0] }, rest: str.slice(k[0].length) };
        }
    }
    // 「人2体」「相手の人3体」「ランダムな相手の人2体」… 2体以上を選ぶ（ランダムなら違う人をN体）
    const m = str.match(/^(ランダムな)?(相手の|自分の他の|自分の|他の)?人(\d+)体/);
    if (m && +m[3] >= 2) {
        const side = { '相手の': 'opp', '自分の他の': 'me', '自分の': 'me', '他の': 'any' }[m[2] || ''] || 'any';
        const exSelf = m[2] === '自分の他の' || m[2] === '他の';
        return { sel: { side, mode: m[1] ? 'random' : 'choose', n: +m[3], exSelf, phrase: m[0] }, rest: str.slice(m[0].length) };
    }
    for (const [phrase, sel] of SELECTORS) {
        if (str.startsWith(phrase)) return { sel: { ...sel, phrase }, rest: str.slice(phrase.length) };
    }
    return null;
}

/** 「突進・必殺」→ ['突進', '必殺']。全部キーワードでなければ null */
function kwList(str) {
    const list = str.split('・').map(k => k.replace(/^「|」$/g, '').trim()).filter(Boolean);
    return list.length && list.every(k => KEYWORDS.includes(k)) ? list : null;
}
const KW_RE = () => KEYWORDS.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

function parseAction(raw) {
    // 末尾の（かっこ書き）は説明として読み飛ばす
    // 頭の「〜なので」「〜したので」は理由（ネタ）として読み飛ばす（カードの文には出る）。「一枚」「一体」「一回」は 1
    const s = norm(raw).replace(/Ｘ/g, 'X').replace(/[（(][^（()）]*[）)]$/, '').trim().replace(/する$/, '').replace(/^.+?ので/, '').replace(/一(?=[枚体回])/g, '1');
    let m;
    // 「〜をN回」「〜をX回」（X＝このターンに使ったカードの枚数）
    if ((m = s.match(/^(.+)を(\d+|X)回$/)) || (m = s.match(/^(.+?)\s*[×✕*](\d+|X)$/))) {
        const inner = parseAction(m[1]);
        if (!inner) return null;
        return { ...inner, repeat: m[2] === 'X' ? 'X' : +m[2] };
    }
    // 「Xが5以上なら〜」… X がその数以上のときだけ
    if ((m = s.match(/^Xが(\d+)以上(?:の時|のとき|なら)?(.+)$/))) {
        const inner = parseAction(m[2]);
        return inner ? { op: 'ifX', min: +m[1], inner } : null;
    }
    // ラストワードで自分を場に戻す・戻した人からラストワードを消す
    if (/^(?:これ|この人)を場に(?:出す|戻す)$/.test(s)) return { op: 'reviveSelf' };
    // 「自分の山札の人全てを+1/+1」… 今山札にある人が育つ。山札から手札や場に出たときに、その分が足される
    if ((m = s.match(/^自分の(?:山札|デッキ)の(?:人|フォロワー)(?:全て|全員|すべて)(?:を|は)?\+(\d+)\/\+(\d+)$/))) return { op: 'deckBuff', atk: +m[1], hp: +m[2] };
    // 「これのコピー1枚を出す」… 場に出たこの人と同じ攻撃・体力・能力の写しを出す（写しの登場時は起きない。倒れたら消える）
    if ((m = s.match(/^(?:これ|この人)の(?:コピー|写し)(?:を)?(?:(\d+)(?:枚|体))?を?(?:自分の)?(?:場に)?出す$/))) return { op: 'copySelf', n: m[1] ? +m[1] : 1 };
    if (/^それ(?:は|の)ラストワードを失う$/.test(s)) return { op: 'loseLastWord' };
    if ((m = s.match(/^カードを(\d+)枚引く$/))) return { op: 'draw', n: +m[1] };
    if ((m = s.match(/^(?:手札に)?「(.+?)」を(?:(\d+)枚)?手札に加える$/)) || (m = s.match(/^手札に「(.+?)」を?(?:(\d+)枚)?加える$/))) return { op: 'addHand', token: m[1], n: m[2] ? +m[2] : 1 };
    // 「それは突進を持つ」… 同じ効果の中で手札に加えたカード・出した人に、能力を付ける
    if ((m = s.match(/^それ(?:は|に)「?(.+?)」?を(?:持つ|与える)$/)) && kwList(m[1])) return { op: 'grantLast', kws: kwList(m[1]) };
    if (/^手札(?:から|の)1枚をシールドに置く$/.test(s)) return { op: 'handToShield', sel: { side: 'me', mode: 'handChoose', phrase: '手札の1枚' } };
    // リリースN … 自分の捨て札から、コストN以下の人を1体出す（コストの大きいものから。同じならランダム）
    // 「リアニメイトN」も同じ
    if ((m = s.match(/^(?:リリース|リアニメイト)(\d+)(?:を[1一]回(?:行う)?)?$/))) return { op: 'release', n: +m[1] };
    // 「山札からタイプ「〇〇」のカードを1枚手札に加える」… そのタイプのカード（人も術も）からランダム。相手には何を加えたか見せない
    if ((m = s.match(/^(?:山札|デッキ)から(?:の)?タイプ\s*[:：]?\s*「?(.+?)」?の(?:カード)?(?:を)?(\d+)枚(?:を)?手札に加える$/))) return { op: 'searchHand', tribe: norm(m[1]), n: +m[2] };
    // 山札から（コストN以下の）（キーワードを持つ）人を1体出す … 合うものからランダム。登場時は起きない
    if ((m = s.match(/^(?:山札|デッキ)から(?:コスト(\d+)以下の)?(?:(.+?)を持つ)?(?:人|フォロワー)を(?:([0-9]+)(?:体|枚))?(?:場に)?出す$/))) {
        const kw = m[2] ? norm(m[2]) : null;
        if (kw && !KEYWORDS.includes(kw)) return null;
        return { op: 'tutor', maxCost: m[1] ? +m[1] : null, kw, n: m[3] ? +m[3] : 1 };
    }
    if ((m = s.match(/^「(.+?)」を(?:(\d+)体)?(?:場に)?出す$/)) || (m = s.match(/^「(.+?)」(\d+)体を(?:場に)?出す$/))) return { op: 'summon', token: m[1], n: m[2] ? +m[2] : 1 };
    if ((m = s.match(/^(?:シールド|縄張り)を(\d+)枚増やす$/))) return { op: 'addTerritory', n: +m[1] };
    if ((m = s.match(/^(?:山札|デッキ)の(?:一番)?上から(\d+)枚をシールドに(?:置く|加える)$/))) return { op: 'addTerritory', n: +m[1] };
    if ((m = s.match(/^相手の(?:シールド|縄張り)を(\d+)枚(?:削る|割る|ブレイク)$/))) return { op: 'breakOpp', n: +m[1] };
    // 自分のシールドを手札に入れる（トリガーも起きる）
    if ((m = s.match(/^(?:自分の)?シールドを(\d+)枚手札に(?:加える|入れる)$/))) return { op: 'selfBreak', n: +m[1] };
    if ((m = s.match(/^マナを(\d+)増やす$/))) return { op: 'mana', n: +m[1] };
    if (/^(追加ターンを行う|追加ターン|もう1ターン行う)$/.test(s)) return { op: 'extraTurn' };
    // 「次の相手のターンの終了まで相手の手札全てはコストを+1」… 相手の次のターンが終わるまで、相手が出すカードのコストが上がる
    if ((m = s.match(/^(?:次の相手のターン(?:の)?(?:終了|終わり)まで)?相手の手札(?:の)?(?:全て|すべて|全部)?(?:の|は)?(?:カードの)?コストを\+(\d+)$/))) return { op: 'oppCostUp', n: +m[1] };
    if (/^山札(の一番上|の上から1枚|から1枚)をタダで(出す|使う)$/.test(s)) return { op: 'castTop' };
    if ((m = s.match(/^相手の手札を(?:ランダムに)?(\d+)枚除外$/))) return { op: 'exileOpp', n: +m[1] };

    const p = parseSelector(s);
    if (!p) return null;
    const { sel, rest } = p;
    if ((m = rest.match(/^に(\d+|X)ダメージ(?:を与える)?$/))) return { op: 'damage', sel, n: m[1] === 'X' ? 'X' : +m[1] };
    if ((m = rest.match(/^を破壊$/))) return { op: 'destroy', sel };
    // 「（対象）に「ラストワード：これと同名のカード1枚を自分の場に出す」を与える」… 倒れたら同じカードの写しを1体出す（分身）
    if ((m = rest.match(/^(?:に|は)「(.+)」を(?:与える|持つ)$/)) && /ラストワード/.test(m[1]) && /(?:これ|同名|同じ名前)/.test(m[1]) && /場に出す/.test(m[1])) return { op: 'grantLW', sel, lw: 'reviveSelf' };
    if ((m = rest.match(/^を消滅(?:させる)?$/))) return { op: 'vanish', sel }; // ラストワードは起きず、捨て札にも行かない
    if ((m = rest.match(/^を手札に戻す$/))) return { op: 'bounce', sel };
    if ((m = rest.match(/^(?:を|は|に)?([+-]\d+)\/([+-]\d+)$/))) return { op: 'buff', sel, atk: +m[1], hp: +m[2] }; // 「それは+1/+1する」も
    if ((m = rest.match(/^の体力を(\d+)回復$/))) return { op: 'heal', sel, n: +m[1] };
    if (/^は次のターン攻撃できない$/.test(rest) || /^を攻撃不能にする$/.test(rest)) return { op: 'stun', sel };
    if ((m = rest.match(/^に「?(.+?)」?を与える$/)) && kwList(m[1])) return { op: 'grant', sel, kws: kwList(m[1]) };
    return null;
}

/** 効果欄 → [{ name, timing, actions, text }]。errors に読めなかった所を積む
 *  - 「。」で文を分ける（「．」「，」で打っても「。」「、」と同じ）。人の効果でタイミングの無い文は、前の文と同じタイミング
 *  - 「それ」は同じカードの効果の中で、直前に出した人・手札に加えたカード（文をまたいでも届く）
 *  - 選択は「選択」の次に（1）（2）…と書く（1行ずつでも続けてもいい）。選択はカードの最後に書く。
 *    前の書き方「選択：A または B」も読める */
function parseEffects(text, type, errors) {
    const effects = [];
    const src = String(text ?? '').replace(/．/g, '。').replace(/，/g, '、');
    const sentences = src.split(/[。\n]/).map(s => s.trim()).filter(Boolean);
    let lastTiming = null;
    let block = null; // 番号付きの選択を組み立て中 { name, timing, head, modes: [{ parts }] }

    const parseActions = (str, timing) => {
        // 「突進、必殺を与える」の読点はキーワードのつなぎ（「突進・必殺」と同じ）
        const kw = KW_RE();
        str = str.replace(new RegExp(`(${kw})[、,](?=(?:${kw})(?:[、,]|を(?:与える|持つ)))`, 'g'), '$1・');
        const actions = [];
        for (const part of str.split(/[、,]/).map(s => s.trim()).filter(Boolean)) {
            const a = parseAction(part);
            if (!a) { errors.push(`「${part}」が読めない（言い回しは カードの書き方.md を見てね）`); continue; }
            if (a.sel && a.sel.mode === 'self' && type === '術') { errors.push(`「${part}」: 術に「この人」は使えない`); continue; }
            if (a.sel && a.sel.mode === 'choose' && type === '人' && timing !== '登場時') {
                errors.push(`「${part}」: 選ぶ対象（〜1体）は登場時だけ。${timing}なら「ランダムな相手の人1体」などにしてね`);
                continue;
            }
            actions.push(a);
        }
        return actions;
    };
    const addModeText = str => {
        // 「（1）A（2）B」と1行に続けて書いても分ける
        for (const piece of str.split(/(?=[（(]\d+[)）])/)) {
            const m = piece.match(/^[（(]\d+[)）]\s*([\s\S]*)$/);
            if (m) block.modes.push({ parts: m[1].trim() ? [m[1].trim()] : [] });
            else if (piece.trim()) {
                if (!block.modes.length) block.modes.push({ parts: [] });
                block.modes[block.modes.length - 1].parts.push(piece.trim());
            }
        }
    };
    const closeBlock = () => {
        if (!block) return;
        const b = block; block = null;
        if (b.modes.length < 2) { errors.push(`「${b.head}」: 選択は（1）（2）のように2つ以上書く`); return; }
        const modes = b.modes.map(md => ({ text: md.parts.join('。'), actions: parseActions(md.parts.join('、'), b.timing) }));
        if (modes.some(md => !md.actions.length)) return;
        const shown = [b.head, ...modes.map((md, i) => `（${i + 1}）${md.text}`)].join('\n');
        effects.push({ name: b.name, timing: b.timing || '使用時', actions: [], modes, text: shown });
    };

    const baseSentences = []; // エンハンスより前の文（「AではなくB」の置き換え元）
    for (const sentence of sentences) {
        if (block) { addModeText(norm(sentence)); continue; }
        let body = norm(sentence);
        let name = null, timing = null, m;
        // 「エンハンスN：〜」… 使うときにマナがN以上あれば、Nマナ払ってこっちの効果になる（術だけ）。後ろの文もエンハンスの中身
        if (effects.enhance) { effects.enhance.body += '。' + body; effects.enhance.text += '。' + sentence; continue; }
        if ((m = body.match(/^エンハンス\s*(\d+)\s*[:：]\s*(.+)$/))) {
            effects.enhance = { n: +m[1], body: m[2].trim(), text: sentence };
            continue;
        }
        baseSentences.push(sentence);
        // 「この試合で自分の場に出た人がN体以上なら「〇〇」になる」… 手札にあるうちに別のカードに変わる（効果ではない）
        if ((m = body.match(/^この試合(?:中)?(?:に|で)?自分の場に出た人が(\d+)体以上(?:の時|のとき|なら)?(?:これは)?「(.+?)」になる$/))) {
            effects.upgrade = { kind: 'myEntered', n: +m[1], to: m[2], text: sentence };
            continue;
        }
        // 「X＝〜」は X の数え方の決まり（効果ではない）
        if ((m = body.replace(/Ｘ/g, 'X').match(/^X\s*[=＝:]\s*(.+)$/))) {
            const def = m[1].trim();
            let mm;
            if ((mm = def.match(/^この試合(?:中)?(?:に|で)?(?:自分の)?(?:場に)?出た(?:タイプ)?「?(.+?)」?(?:カード|の人)?の(?:枚数|数)$/))) effects.xDef = { kind: 'played', match: mm[1], text: sentence };
            else if (/^このターンに使ったカードの枚数/.test(def)) effects.xDef = { kind: 'turn', text: sentence };
            else if (/^(?:今)?(?:お互いの|両方の)?場に(?:いる|出ている)人(?:全員)?の数$/.test(def)) effects.xDef = { kind: 'field', text: sentence };
            else if (/^(?:選んだ|その)(?:人|フォロワー)の(?:今の)?体力$/.test(def)) effects.xDef = { kind: 'chosenHp', text: sentence };
            else errors.push(`「${sentence}」: X の数え方が読めない（「この試合で自分の場に出たタイプ〇〇の人の数」「このターンに使ったカードの枚数」「場にいる人の数」など）`);
            continue;
        }
        if ((m = body.match(/^【(.+?)】\s*/))) { name = m[1]; body = body.slice(m[0].length); }
        if ((m = body.match(HAND_ALLY_DIE))) {
            timing = '手札味方破壊時'; body = body.slice(m[0].length);
            const mm = body.match(/^(?:これ|この(?:カード|人))(?:を|は)\+?(\d+)\/\+?(\d+)(?:する)?$/);
            if (type !== '人' || !mm) { errors.push(`「${sentence}」: 手札で働く効果は、今は人の「これを+1/+1する」だけ`); continue; }
            effects.push({ name, timing, actions: [{ op: 'handBuff', atk: +mm[1], hp: +mm[2] }], text: sentence });
            lastTiming = timing;
            continue;
        }
        if ((m = body.match(ALLY_ENTER))) { timing = '味方登場時'; body = body.slice(m[0].length); }
        else if ((m = body.match(/^([^:]+?):\s*/)) && TIMINGS.includes(m[1])) { timing = m[1]; body = body.slice(m[0].length); }
        if (timing === 'ラストワード') timing = '退場時';
        if ((m = body.match(/^使用時:\s*/))) { body = body.slice(m[0].length); }
        const written = !!(name || timing); // 技名かタイミングを書いた文は、新しい効果の始まり
        // 人の効果でタイミングの無い文は、前の文の続き（「登場時：〜を出す。それに突進を与える」）
        if (type === '人' && !timing && lastTiming) timing = lastTiming;

        if (type === '人' && !timing) {
            errors.push(`「${sentence}」: 人の効果には「登場時：」「ラストワード：」などのタイミングが要る`);
            continue;
        }
        if (type === '術' && timing) {
            errors.push(`「${sentence}」: 術にはタイミングを書かない（使ったときにすぐ発動する）`);
            continue;
        }
        if (timing) lastTiming = timing;
        if ((m = body.match(/^選択:?\s*([\s\S]*)$/))) {
            const rest = m[1].trim();
            if (/または/.test(rest)) {
                // 前の書き方: 選択：A または B
                const texts = rest.split(/\s*または\s*/).map(s => s.trim()).filter(Boolean);
                if (texts.length < 2) { errors.push(`「${sentence}」: 選択は（1）（2）のように2つ以上書く`); continue; }
                const modes = texts.map(t => ({ text: t, actions: parseActions(t, timing) }));
                if (modes.some(md => !md.actions.length)) continue;
                effects.push({ name, timing: timing || '使用時', actions: [], modes, text: sentence });
                continue;
            }
            // 選択（1）〜（2）〜 … ここから最後までが選び方
            const head = sentence.replace(/[（(]\d+[)）][\s\S]*$/, '').replace(/[:：]\s*$/, '').trim() || '選択';
            block = { name, timing, head, modes: [] };
            if (rest) addModeText(rest);
            continue;
        }
        const actions = parseActions(body, timing);
        if (!actions.length) continue;
        // 技名もタイミングも書いていない文は、前の効果の続きとして1つにまとめる（カードでも1行で「〜。〜」と出る）
        const prev = effects[effects.length - 1];
        if (!written && prev && !prev.modes && prev.timing === (timing || '使用時')) {
            prev.actions.push(...actions);
            prev.text += '。' + sentence;
            continue;
        }
        effects.push({ name, timing: timing || '使用時', actions, text: sentence });
    }
    closeBlock();
    if (effects.enhance) {
        const en = effects.enhance;
        // 「2体ではなく4体」… 元の効果の文の「2体」を「4体」に置き換えたものがエンハンスの効果
        // それ以外は、元の効果に加えて起きる（人なら登場時に）
        const mm = en.body.match(/^(.+?)ではなく(.+?)$/);
        const base = baseSentences.join('。');
        if (mm) {
            if (!base.includes(mm[1])) errors.push(`「${en.text}」: 元の効果に「${mm[1]}」が無い`);
            en.effects = parseEffects(base.split(mm[1]).join(mm[2]), type, errors);
        } else {
            const extra = parseEffects(type === '人' && !/^(?:【.+?】)?[^:]+:/.test(en.body) ? '登場時:' + en.body : en.body, type, errors);
            if (!extra.length) errors.push(`「${en.text}」: エンハンスの効果が読めない`);
            en.effects = [...effects, ...extra];
        }
    }
    return effects;
}

// ------------------------------------------------------------
// 読み込み
// ------------------------------------------------------------

/** Node: cards.csv と photos/ から読む */
function loadCards(csvPath = CSV_PATH) {
    return buildCards(fs.readFileSync(csvPath, 'utf8'), name => fs.existsSync(path.join(PHOTO_DIR, name)));
}

/** CSV の文字列から組み立てる。hasImage(ファイル名) で写真があるか答える */
function buildCards(csvText, hasImage = () => true) {
    const rows = parseCSV(csvText);
    const header = rows.shift().map(h => h.trim());
    const col = name => header.indexOf(name);
    const need = ['id', '名前', '種類', 'コスト'];
    for (const n of need) if (col(n) < 0) throw new Error(`cards.csv に「${n}」列が無い`);
    const get = (r, name) => (col(name) >= 0 ? (r[col(name)] ?? '').trim() : '');

    const cards = {};
    const problems = []; // { id, name, line, errors }
    rows.forEach((r, i) => {
        const line = i + 2;
        const errors = [];
        const id = get(r, 'id');
        const name = get(r, '名前');
        let type = get(r, '種類');
        if (!id) { problems.push({ id: '?', name, line, errors: ['id が空'] }); return; }
        if (cards[id]) errors.push(`id「${id}」が重複している`);
        if (type !== '人' && type !== '術') errors.push(`種類は「人」か「術」（今は「${type}」）`);

        const keywords = get(r, 'キーワード').split(/[・、,\s]+/).map(norm).filter(Boolean)
            .map(k => ({ 'とびだす': 'トリガー', 'かばう': '守護', 'かばう無視': '守護無視', '速攻': '疾走', '突撃': '突進' }[k] || k)); // 別名でも読めるように
        for (const k of keywords) if (!KEYWORDS.includes(k)) errors.push(`キーワード「${k}」は無い（使えるのは ${KEYWORDS.join('・')}）`);

        const def = {
            id, name, type,
            cost: num(get(r, 'コスト')),
            atk: type === '人' ? num(get(r, '攻撃')) : 0,
            hp: type === '人' ? num(get(r, '体力'), 1) : 0,
            keywords: keywords.filter(k => KEYWORDS.includes(k)),
            tribes: get(r, 'タイプ').split(/[・、,\s]+/).map(norm).filter(Boolean), // 「X＝この試合で自分の場に出たタイプ〇〇の人の数」で数える仲間
            effectText: get(r, '効果'),
            quote: get(r, 'ひとこと'),
            image: get(r, '画像') || null,
            inDeck: get(r, 'デッキ') === '' ? true : num(get(r, 'デッキ')) > 0,   // デッキに入れられるカード（0 は効果で出てくるだけ）
            starter: col('おまかせ') >= 0 ? num(get(r, 'おまかせ')) : null,      // おまかせデッキに入れる枚数
            line,
        };
        if (type === '人' && def.hp <= 0) errors.push('人の体力は1以上');
        def.effects = parseEffects(def.effectText, type, errors);
        def.xDef = def.effects.xDef || null;
        def.upgrade = def.effects.upgrade || null;
        def.enhance = def.effects.enhance ? { n: def.effects.enhance.n, effects: def.effects.enhance.effects, text: def.effects.enhance.text } : null;

        // 選ぶ対象は1枚に1種類まで（2種類あると、どれを何に使うか画面で伝えられない）。
        // 同じ言い回しを2回書いたら同じ人に効く（「自分の人1体を+0/+3、自分の人1体に守護を与える」）
        // 「選択」のカードは、選んだ1つの中で1種類まで
        const chooseSel = actions => {
            const ch = actions.flatMap(a => (a.op === 'ifX' ? [a.inner] : [a])).filter(a => a.sel && (a.sel.mode === 'choose' || a.sel.mode === 'handChoose'));
            if (new Set(ch.map(a => a.sel.phrase)).size > 1) errors.push('選ぶ対象（〜1体）は1枚に1種類まで');
            return ch[0] ? ch[0].sel : null;
        };
        const modal = def.effects.filter(e => e.modes);
        if (modal.length > 1) errors.push('「選択」は1枚に1つまで');
        def.target = chooseSel(def.effects.filter(e => !e.modes).flatMap(e => e.actions));
        def.modes = null;
        if (modal.length) {
            if (def.target) errors.push('「選択」のあるカードは、ほかの効果で対象を選べない');
            def.modes = modal[0].modes.map(md => ({ text: md.text, target: chooseSel(md.actions) }));
            def.target = null;
        }

        if (def.image && !hasImage(def.image)) {
            errors.push(`写真 photos/${def.image} が見つからない（仮の絵で表示する）`);
            def.image = null;
        }
        if (errors.length) problems.push({ id, name, line, errors });
        cards[id] = def;
    });

    // 「取り巻き」を出す、の名前を id に結びつける
    const byName = {};
    for (const c of Object.values(cards)) {
        if (!byName[c.name] || !c.inDeck) byName[c.name] = c.id;
    }
    // 「〇〇」になる、の名前を id に結びつける
    for (const c of Object.values(cards)) {
        if (!c.upgrade) continue;
        const uid = cards[c.upgrade.to] ? c.upgrade.to : byName[c.upgrade.to];
        if (!uid) {
            const p = problems.find(p => p.id === c.id) || (problems.push({ id: c.id, name: c.name, line: c.line, errors: [] }), problems[problems.length - 1]);
            p.errors.push(`変わる先「${c.upgrade.to}」が cards.csv に無い`);
        } else c.upgrade.toId = uid;
    }
    for (const c of Object.values(cards)) {
        for (const e of [...c.effects, ...(c.enhance ? c.enhance.effects : [])]) for (const a0 of (e.modes ? e.modes.flatMap(md => md.actions) : e.actions)) {
            const a = a0.op === 'ifX' ? a0.inner : a0;
            if (a.op === 'addHand') {
                const hid = cards[a.token] ? a.token : byName[a.token];
                if (!hid) {
                    const p = problems.find(p => p.id === c.id) || (problems.push({ id: c.id, name: c.name, line: c.line, errors: [] }), problems[problems.length - 1]);
                    p.errors.push(`手札に加える「${a.token}」が cards.csv に無い`);
                    a.tokenId = null;
                } else a.tokenId = hid;
                continue;
            }
            if (a.op === 'searchHand') {
                if (!Object.values(cards).some(x => x.inDeck && (x.tribes || []).includes(a.tribe))) {
                    const p = problems.find(p => p.id === c.id) || (problems.push({ id: c.id, name: c.name, line: c.line, errors: [] }), problems[problems.length - 1]);
                    p.errors.push(`タイプ「${a.tribe}」のカードが cards.csv に無い（タイプの欄に書く）`);
                }
                continue;
            }
            if (a.op !== 'summon') continue;
            const tid = cards[a.token] ? a.token : byName[a.token];
            if (!tid || cards[tid].type !== '人') {
                const p = problems.find(p => p.id === c.id) || (problems.push({ id: c.id, name: c.name, line: c.line, errors: [] }), problems[problems.length - 1]);
                p.errors.push(`出す人「${a.token}」が cards.csv に無い`);
                a.tokenId = null;
            } else a.tokenId = tid;
        }
    }

    // 致命的なエラー（読めない効果を含む）のカードはデッキに入れない。写真が無いだけなら入れる
    const fatal = new Set(problems.filter(p => p.errors.some(e => !e.startsWith('写真'))).map(p => p.id));
    // 使えるカード（デッキを組むときの候補）と、おまかせデッキ（デッキを組んでいない人と CPU が使う）
    const pool = Object.values(cards).filter(c => c.inDeck && !fatal.has(c.id)).map(c => c.id);
    const hasStarter = pool.some(id => cards[id].starter != null);
    const deck = [];
    for (const id of pool) for (let i = 0; i < (hasStarter ? (cards[id].starter || 0) : 1); i++) deck.push(id);
    return { cards, deck, pool, problems };
}

/** 各自が組んだデッキの点検。問題なければ null、あれば理由 */
function deckProblem(ids, built, rules) {
    if (!Array.isArray(ids)) return 'デッキが無い';
    if (ids.length !== rules.deckSize) return `${rules.deckSize}枚ちょうどにしてね（今 ${ids.length}枚）`;
    const count = {};
    for (const id of ids) {
        if (!built.pool.includes(id)) return '使えないカードが入っている';
        count[id] = (count[id] || 0) + 1;
        if (count[id] > rules.maxCopies) return `同じカードは${rules.maxCopies}枚まで`;
    }
    return null;
}

// ------------------------------------------------------------
// CPU のデッキ。カードの中身（種類・コスト・キーワード・タイプ・効果）から、テーマごとに組む。
// カードの名前はここに書かない（公開する JS に名前を出さないため）
// ------------------------------------------------------------

/** そのカードの効果でやること（選択・「Xが N 以上なら」の中も） */
function cardOps(c) {
    const acts = (c.effects || []).flatMap(e => (e.modes ? e.modes.flatMap(md => md.actions) : e.actions));
    return acts.flatMap(a => (a.op === 'ifX' ? [a, a.inner] : [a]));
}
const REMOVAL = new Set(['damage', 'destroy', 'bounce', 'stun']);

/** テーマの一覧。weight はそのカードの入れやすさ（10 以上はほぼ必ず2枚） */
function cpuThemes(built) {
    const { cards, pool } = built;
    const C = id => cards[id];
    const has = (c, k) => c.keywords.includes(k);
    const starterBonus = c => (c.starter ? 2 : 0); // テーマに関係ない枠は、おまかせデッキのカードを選びやすく
    const themes = [
        { key: 'starter', label: 'おまかせ' },
        { key: 'mix', label: 'ごちゃまぜ', weight: () => 1 },
        {
            key: 'aggro', label: '速攻', minUnits: 11, maxHigh: 2,
            weight: c => c.type === '人'
                ? 2 + (c.cost <= 2 ? 3 : c.cost <= 3 ? 1.5 : c.cost <= 4 ? 0.5 : 0.1) + (has(c, '疾走') || has(c, '突進') ? 3 : 0) + (has(c, '攻撃できない') ? -1.5 : 0)
                : (c.cost <= 2 ? 1 : 0.3) + (cardOps(c).some(a => a.op === 'damage' || a.op === 'grant' || a.op === 'buff') ? 1 : 0),
        },
        {
            key: 'control', label: '守り', minUnits: 8, maxHigh: 6,
            weight: c => 1 + (has(c, '守護') ? 5 : 0) + (has(c, 'トリガー') ? 3 : 0) + (c.type === '人' && c.hp >= 5 ? 3 : 0)
                + (cardOps(c).some(a => REMOVAL.has(a.op)) ? 3 : 0) + (cardOps(c).some(a => a.op === 'draw') ? 1.5 : 0)
                + (has(c, '疾走') ? -0.5 : 0),
        },
        { key: 'trigger', label: 'トリガー', minUnits: 8, maxHigh: 6, weight: c => (has(c, 'トリガー') ? 12 : 1) },
    ];
    // タイプごと: そのタイプの人、そのタイプを数えるカード、そのタイプの人を出す・加えるカード
    const tribes = [...new Set(pool.flatMap(id => C(id).tribes || []))];
    for (const t of tribes) {
        if (pool.filter(id => (C(id).tribes || []).includes(t)).length < 2) continue;
        themes.push({
            key: 'tribe:' + t, label: t, minUnits: 8, maxHigh: 5,
            weight: c => {
                if ((c.tribes || []).includes(t)) return 12;
                if (c.xDef && c.xDef.match === t) return 4; // そのタイプを数えるカードは入りやすいくらい（芯にはしない）
                const makes = cardOps(c).some(a => ((a.op === 'summon' || a.op === 'addHand') && a.tokenId && (C(a.tokenId).tribes || []).includes(t)) || (a.op === 'searchHand' && a.tribe === t));
                return makes ? 6 : 1 + starterBonus(c);
            },
        });
    }
    return themes;
}

/** テーマに沿ってデッキを組む。rng は 0〜1 の乱数。決まり（枚数・同じカードの上限）は守る */
function themedDeck(built, rules, theme, rng = Math.random) {
    if (!theme.weight) return built.deck.slice();
    const { cards, pool } = built;
    const size = rules.deckSize, max = rules.maxCopies;
    const minUnits = theme.minUnits || 9, maxHigh = theme.maxHigh ?? 5; // 人の最低枚数・コスト6以上の上限
    const count = {}, deck = [];
    const units = () => deck.filter(id => cards[id].type === '人').length;
    const high = () => deck.filter(id => cards[id].cost >= 6).length;
    const ok = id => (count[id] || 0) < max && !(cards[id].cost >= 6 && high() >= maxHigh);
    const add = id => { deck.push(id); count[id] = (count[id] || 0) + 1; };
    // 芯になるカード（重み 10 以上）は先に2枚ずつ。多すぎたら半分まで
    const core = pool.filter(id => theme.weight(cards[id]) >= 10);
    for (const id of core.sort(() => rng() - 0.5)) for (let i = 0; i < max && deck.length < size / 2 && ok(id); i++) add(id);
    for (let guard = 0; deck.length < size && guard < 1000; guard++) {
        const needUnits = minUnits - units() >= size - deck.length; // 残りは人でないと人が足りない
        const cand = pool.filter(id => ok(id) && (!needUnits || cards[id].type === '人'));
        if (!cand.length) break;
        const ws = cand.map(id => Math.max(0.05, theme.weight(cards[id])));
        let r = rng() * ws.reduce((a, b) => a + b, 0), i = 0;
        while (i < cand.length - 1 && (r -= ws[i]) > 0) i++;
        add(cand[i]);
    }
    return deck.length === size ? deck : built.deck.slice();
}

/** 画面に送る形（効果の内部表現は送らない） */
function cardsForClient(cards, imageUrl = name => `/photos/${encodeURIComponent(name)}`) {
    const out = {};
    for (const c of Object.values(cards)) {
        out[c.id] = {
            id: c.id, name: c.name, type: c.type, cost: c.cost, atk: c.atk, hp: c.hp,
            keywords: c.keywords, tribes: c.tribes || [], effects: [...(c.xDef ? [{ name: null, text: c.xDef.text }] : []), ...c.effects.map(e => ({ name: e.name, text: e.text.replace(/^【.+?】\s*/, '') })), ...(c.upgrade ? [{ name: null, text: c.upgrade.text }] : []), ...(c.enhance ? [{ name: null, text: c.enhance.text }] : [])],
            enhance: c.enhance ? { n: c.enhance.n } : null,
            quote: c.quote, image: c.image ? imageUrl(c.image) : null,
            inDeck: c.inDeck, target: c.target ? c.target.phrase : null, targetCount: c.target ? (c.target.n || 1) : 0,
            xDef: c.xDef ? { kind: c.xDef.kind, match: c.xDef.match || null, text: c.xDef.text } : null,
            upgrade: c.upgrade && c.upgrade.toId ? { n: c.upgrade.n, to: c.upgrade.toId, text: c.upgrade.text } : null,
            xMins: c.effects.flatMap(e => (e.modes ? e.modes.flatMap(md => md.actions) : e.actions)).filter(a => a.op === 'ifX').map(a => a.min),
            modes: c.modes ? c.modes.map(md => ({ text: md.text, target: md.target ? md.target.phrase : null, targetCount: md.target ? (md.target.n || 1) : 0 })) : null,
        };
    }
    return out;
}

const API = { loadCards, buildCards, deckProblem, cardsForClient, parseCSV, parseEffects, cpuThemes, themedDeck, KEYWORDS, KEYWORD_HELP };
if (IS_NODE) module.exports = API; else window.MiuchiCards = API;
})();
