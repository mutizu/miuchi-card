// link.js — 画面（app.js）とゲームの進行をつなぐ。前のサーバー版の socket.io と同じ口（emit / on）を持つ
//
// サーバーは無い。部屋を作った人（ホスト）のブラウザがルールを回し、相手には中継越しに
// 「その人に見せてよい盤面」だけを送る。CPU戦は通信せず、自分のブラウザの中だけで完結する。
//   ホスト → 相手: room（部屋の様子）/ state（盤面）/ ack（行動の結果）/ joined / pong
//   相手 → ホスト: join / action / rematch / leave / ping
// ホストは部屋と試合を localStorage に残すので、画面を再読み込みしても続きから遊べる。
(function () {
    'use strict';
    const E = window.MiuchiEngine, B = window.MiuchiBot;
    const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 口で伝えやすいように I O 0 1 を抜いてある
    const BOT_DELAY_MS = 1100;
    const PING_MS = 4000;
    const GONE_MS = 15000;         // これだけ便りが無ければ「接続待ち」と表示する
    const LOCAL_DEV = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    const LS = {
        get(k) { try { return localStorage.getItem(k); } catch { return null; } },
        set(k, v) { try { localStorage.setItem(k, v); } catch { } },
        del(k) { try { localStorage.removeItem(k); } catch { } },
    };
    const rand = n => crypto.getRandomValues(new Uint32Array(1))[0] % n;
    // CPU の強さ（bot.js の level）と、名前の頭につける言葉。ふつうは何もつけない
    const LEVEL_NAME = { easy: 'かんたん', normal: '', hard: 'バカ強い', cheat: 'チート' };
    const newId = () => Math.random().toString(36).slice(2, 12);

    function create() {
        const handlers = {};
        const fire = (ev, data) => (handlers[ev] || []).forEach(f => { try { f(data); } catch (e) { console.error(e); } });
        let ctx = null;      // { key, cards, payload }
        let net = null;
        let host = null, guest = null;

        function getNet() {
            if (!net) {
                net = MiuchiNet.connect(ctx.key);
                let was = null;
                net.onStatus(up => {
                    if (was === true && !up) fire('disconnect');
                    was = up;
                });
            }
            return net;
        }
        async function topics(code) {
            const id = await MiuchiCrypto.roomId(ctx.key.raw, code);
            const base = `miuchi/v1/${id}/`;
            return { host: base + 'h', guest: gid => base + 'g/' + gid };
        }

        // ============================================================
        // ホスト（部屋を作った人のブラウザ）
        // ============================================================
        function Host(room) {
            // room = { code, seats:[{name,token,local:true}, {name,token,gid,bot,lastSeen}|null], nextFirst, rematch:[], game }
            room.rematch = new Set(room.rematch || []);
            let T = null, botTimer = null, stateSeq = 0, beat = null;
            const lastAction = {}; // 座席 -> { id, res }（同じ行動が2度届いても1回だけ処理する）

            const remote = () => room.seats[1] && !room.seats[1].bot ? room.seats[1] : null;
            const isConnected = s => !!s && (s.bot || s.local || Date.now() - (s.lastSeen || 0) < GONE_MS);
            const info = me => ({
                code: room.code, you: me, started: !!room.game,
                seats: room.seats.map(s => s && { name: s.name, connected: isConnected(s), bot: !!s.bot }),
                rematch: [...room.rematch],
            });
            const toGuest = body => { const r = remote(); if (r && r.gid && T) getNet().pub(T.guest(r.gid), body); };

            function save() {
                const g = room.game ? (({ cards, rng, events, ...rest }) => rest)(room.game) : null;
                LS.set('miuchi.host', JSON.stringify({
                    code: room.code, nextFirst: room.nextFirst, rematch: [...room.rematch], game: g,
                    seats: room.seats.map(s => s && { name: s.name, token: s.token, gid: s.gid, bot: !!s.bot, local: !!s.local, deck: s.deck || null, level: s.level || null }),
                }));
            }
            function sendRoom() {
                fire('room', info(0));
                toGuest({ t: 'room', info: info(1) });
            }
            function sendState(events = []) {
                if (!room.game) return;
                fire('state', { view: E.viewFor(room.game, 0), events: E.eventsFor(events, 0) });
                if (remote()) toGuest({ t: 'state', seq: ++stateSeq, view: E.viewFor(room.game, 1), events: E.eventsFor(events, 1) });
                save();
            }
            // 各自が組んだデッキ。組んでいない・決まりに合わない・カードが変わって使えないときは、おまかせデッキ
            function deckOf(seat) {
                const d = seat && seat.deck;
                return d && !MiuchiCards.deckProblem(d, ctx.cards, E.RULES) ? d : ctx.cards.deck;
            }
            // CPU は試合ごとにテーマを選んでデッキを組む（前の試合と同じテーマは避ける）。名前にテーマを出す
            function pickCpuDecks() {
                for (const seat of room.seats) {
                    if (!seat || !seat.bot) continue;
                    // 決まったデッキを使わせるとき（カードが変わって使えなくなっていたら、テーマで組む）
                    if (seat.fixed && !MiuchiCards.deckProblem(seat.fixed.deck, ctx.cards, E.RULES)) {
                        seat.deck = seat.fixed.deck.slice();
                        seat.name = `${LEVEL_NAME[seat.level] || ''}CPU（${seat.fixed.name}）`;
                        continue;
                    }
                    const all = MiuchiCards.cpuThemes(ctx.cards);
                    const themes = all.filter(t => t.key !== seat.theme);
                    const t = themes[rand(themes.length)] || all[0];
                    seat.theme = t.key;
                    seat.deck = MiuchiCards.themedDeck(ctx.cards, E.RULES, t, () => rand(2 ** 30) / 2 ** 30);
                    seat.name = `${LEVEL_NAME[seat.level] || ''}CPU（${t.label}）`;
                }
            }
            function startGame() {
                room.rematch.clear();
                pickCpuDecks();
                const first = room.nextFirst;
                room.nextFirst = 1 - first;
                room.game = E.createGame({
                    cards: ctx.cards.cards, decks: room.seats.map(deckOf),
                    names: room.seats.map(s => s.name), first, seed: rand(2 ** 31),
                });
                sendRoom();
                sendState(room.game.events);
                scheduleBot();
            }
            function applyAction(seat, action) {
                let r;
                try { r = E.apply(room.game, seat, action); }
                catch (e) { console.error(e); return { ok: false, error: 'エラーが起きた。もう一度試してね' }; }
                if (r.ok) { sendState(r.events); scheduleBot(); }
                return { ok: r.ok, error: r.error };
            }
            function scheduleBot() {
                clearTimeout(botTimer);
                const g = room.game;
                if (!g || g.winner !== null) return;
                const actor = g.pending.length ? g.pending[0].side : g.active;
                if (!room.seats[actor] || !room.seats[actor].bot) return;
                botTimer = setTimeout(() => {
                    if (room.game !== g || g.winner !== null) return;
                    try {
                        const a = B.decide(g, actor, room.seats[actor].level || 'normal');
                        if (!a) return;
                        const r = E.apply(g, actor, a);
                        if (!r.ok) { console.error('CPU が不正な行動:', a, r.error); E.apply(g, actor, { type: 'end' }); }
                        sendState(r.events);
                        scheduleBot();
                    } catch (e) { console.error('CPU の処理で失敗', e); }
                }, BOT_DELAY_MS);
            }
            function rematch(seat) {
                if (!room.game || room.game.winner === null) return;
                room.rematch.add(seat);
                room.seats.forEach((s, k) => s && s.bot && room.rematch.add(k));
                if (room.rematch.size === 2) startGame();
                else { sendRoom(); save(); }
            }

            // 相手からの手紙
            function onGuest(m) {
                if (!m || typeof m !== 'object') return;
                const r = remote();
                if (m.t === 'join') {
                    const reply = body => getNet().pub(T.guest(m.gid), body);
                    if (r && r.token === m.token) {            // 戻ってきた（再読み込み・つなぎ直し）
                        r.gid = m.gid; r.lastSeen = Date.now();
                    } else if (!room.seats[1] && !room.game) { // 空いている席に座る
                        room.seats[1] = { name: m.name, token: m.token, gid: m.gid, lastSeen: Date.now(), deck: Array.isArray(m.deck) ? m.deck.slice(0, 60) : null };
                    } else {
                        reply({ t: 'joined', ok: false, error: room.game ? 'もう試合が始まってる' : '満員だよ' });
                        return;
                    }
                    reply({ t: 'joined', ok: true, code: room.code });
                    if (!room.game) startGame();
                    else { sendRoom(); toGuest({ t: 'state', seq: ++stateSeq, view: E.viewFor(room.game, 1), events: [] }); }
                    save();
                    return;
                }
                if (!r || m.gid !== r.gid) return; // 席の無い人の手紙は無視
                const wasGone = !isConnected(r);
                r.lastSeen = Date.now();
                if (wasGone) sendRoom();
                switch (m.t) {
                    case 'ping': toGuest({ t: 'pong' }); break;
                    case 'action': {
                        if (!room.game) { toGuest({ t: 'ack', id: m.id, ok: false, error: '試合中じゃない' }); break; }
                        let res = lastAction[1] && lastAction[1].id === m.id ? lastAction[1].res : null;
                        if (!res) { res = applyAction(1, m.a); lastAction[1] = { id: m.id, res }; }
                        toGuest({ t: 'ack', id: m.id, ...res });
                        break;
                    }
                    case 'rematch': rematch(1); break;
                    case 'leave':
                        if (room.game && room.game.winner === null) applyAction(1, { type: 'surrender' });
                        if (!room.game) { room.seats[1] = null; sendRoom(); save(); }
                        break;
                }
            }

            async function listen() {
                if (room.seats[1] && room.seats[1].bot) return; // CPU戦は通信しない
                T = await topics(room.code);
                getNet().sub(T.host, onGuest);
                // 相手の様子（便りが途絶えたら「接続待ち」）を見張る
                let lastShown = isConnected(remote());
                beat = setInterval(() => {
                    const now = isConnected(remote());
                    if (now !== lastShown) { lastShown = now; sendRoom(); }
                }, 2000);
            }

            return {
                room,
                async start() {
                    await listen();
                    if (room.game) { sendRoom(); sendState([]); scheduleBot(); }
                    else if (room.seats[1]) startGame();
                    else { sendRoom(); save(); }
                },
                action(a) {
                    if (!room.game) return { ok: false, error: '試合中じゃない' };
                    return applyAction(0, a);
                },
                rematch: () => rematch(0),
                leave() {
                    if (room.game && room.game.winner === null && remote()) applyAction(0, { type: 'surrender' });
                    clearTimeout(botTimer); clearInterval(beat);
                    if (T) getNet().unsub(T.host);
                    LS.del('miuchi.host');
                },
                dev(d) {
                    if (!LOCAL_DEV || !room.game) return { ok: false };
                    const g = room.game, p = g.players[0];
                    if (d.give && ctx.cards.cards[d.give]) p.hand.push({ uid: g.seq++, id: d.give });
                    if (d.territoryTop && ctx.cards.cards[d.territoryTop]) p.territory.unshift(d.territoryTop);
                    if (d.mana) { p.mana = d.mana; p.maxMana = Math.max(p.maxMana, d.mana); }
                    if (d.entered != null) p.entered = d.entered;
                    g.events = [];
                    if (d.breakSelf) E.breakTerritory(g, 0, d.breakSelf, 'dev');
                    sendState(g.events);
                    return { ok: true };
                },
            };
        }

        function newHost({ name, token, cpu, deck, cpuDeck, cpuLevel }) {
            let code = '';
            for (let i = 0; i < 4; i++) code += CODE_CHARS[rand(CODE_CHARS.length)];
            // cpuDeck: { deck, name } を渡すと、CPU はそのデッキを毎回使う（無ければテーマを選んで組む）
            const fixed = cpuDeck && Array.isArray(cpuDeck.deck) ? { deck: cpuDeck.deck.slice(), name: String(cpuDeck.name || '').slice(0, 16) } : null;
            return Host({
                code, nextFirst: rand(2), rematch: [], game: null,
                seats: [{ name, token, local: true, deck: deck || null }, cpu ? { name: 'CPU', bot: true, fixed, level: LEVEL_NAME[cpuLevel] !== undefined ? cpuLevel : 'normal' } : null],
            });
        }

        function restoreHost(code) {
            let saved = null;
            try { saved = JSON.parse(LS.get('miuchi.host') || 'null'); } catch { }
            if (!saved || saved.code !== code) return null;
            if (saved.game) {
                saved.game = Object.assign(saved.game, { cards: ctx.cards.cards, rng: E.mulberry32(rand(2 ** 31)), events: [] });
                // 保存したあとにカードが変わっていたら（公開版を作り直したなど）続きは遊べない
                const ids = [].concat(...saved.game.players.map(p => [...p.deck, ...p.territory, ...p.hand.map(c => c.id), ...p.field.map(u => u.id)]));
                if (ids.some(id => !ctx.cards.cards[id])) saved.game = null;
            }
            return Host(saved);
        }

        // ============================================================
        // 相手（部屋番号で入った人のブラウザ）
        // ============================================================
        function Guest(code, name, token, deck, done) {
            const gid = newId();
            let T = null, lastPong = Date.now(), stateSeq = 0, ping = null, joined = false, gone = false;
            const waiting = {}; // 行動 id -> { cb, tries, timer }

            const send = body => getNet().pub(T.host, { ...body, gid });
            function onHost(m) {
                if (!m || typeof m !== 'object') return;
                lastPong = Date.now();
                if (gone) { gone = false; fire('reconnect'); }
                switch (m.t) {
                    case 'joined':
                        if (joined) return;
                        joined = true;
                        done(m.ok ? { ok: true, code } : { ok: false, error: m.error });
                        if (!m.ok) stop();
                        break;
                    case 'room': fire('room', m.info); break;
                    case 'state':
                        if (m.seq <= stateSeq) return; // 古い盤面（中継の行き違い）は捨てる
                        stateSeq = m.seq;
                        fire('state', { view: m.view, events: m.events });
                        break;
                    case 'ack': {
                        const w = waiting[m.id];
                        if (!w) return;
                        clearTimeout(w.timer); delete waiting[m.id];
                        w.cb({ ok: m.ok, error: m.error });
                        break;
                    }
                }
            }
            function stop() { clearInterval(ping); if (T) getNet().unsub(T.guest(gid)); }

            (async () => {
                T = await topics(code);
                getNet().sub(T.guest(gid), onHost);
                // 部屋が見つかるまで何度か呼ぶ。8秒で諦める
                let tries = 0;
                const knock = () => {
                    if (joined) return;
                    if (++tries > 4) { joined = true; stop(); done({ ok: false, error: 'その部屋番号の部屋が見つからない（部屋を作った人の画面が開いているか確かめてね）' }); return; }
                    send({ t: 'join', token, name, deck });
                    setTimeout(knock, 2000);
                };
                knock();
                ping = setInterval(() => {
                    if (!joined) return;
                    send({ t: 'ping' });
                    if (!gone && Date.now() - lastPong > GONE_MS) { gone = true; fire('disconnect'); }
                }, PING_MS);
            })();

            return {
                action(a, cb) {
                    const id = newId();
                    const w = { cb, tries: 0, timer: null };
                    waiting[id] = w;
                    const attempt = () => {
                        if (++w.tries > 3) { delete waiting[id]; cb({ ok: false, error: '届かなかった。通信を確かめてもう一度' }); return; }
                        send({ t: 'action', id, a });
                        w.timer = setTimeout(attempt, 4000);
                    };
                    attempt();
                },
                rematch: () => send({ t: 'rematch' }),
                leave() { send({ t: 'leave' }); stop(); },
            };
        }

        // ============================================================
        // 画面からの呼び出し（前の socket.io と同じ名前）
        // ============================================================
        function leaveAll() {
            if (host) { host.leave(); host = null; }
            if (guest) { guest.leave(); guest = null; }
        }

        return {
            /** 合言葉で鍵が開いたら呼ぶ */
            init(c) {
                ctx = c;
                fire('cards', c.payload);
                fire('connect');
            },
            on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
            emit(ev, data = {}, cb = () => { }) {
                if (!ctx) return cb({ ok: false, error: 'まだ準備中' });
                switch (ev) {
                    case 'create': {
                        leaveAll();
                        host = newHost({ name: String(data.name || 'ななし').slice(0, 12), token: data.token, cpu: !!data.cpu, deck: data.deck, cpuDeck: data.cpuDeck, cpuLevel: data.cpuLevel });
                        LS.set('miuchi.role', 'host');
                        cb({ ok: true, code: host.room.code });
                        host.start();
                        break;
                    }
                    case 'join': {
                        const code = String(data.code || '').toUpperCase().trim();
                        // 自分が作った部屋なら、保存してある続きから
                        const mine = LS.get('miuchi.role') === 'host' ? restoreHost(code) : null;
                        if (mine) {
                            leaveAll();
                            host = mine;
                            cb({ ok: true, code });
                            host.start();
                            break;
                        }
                        leaveAll();
                        LS.set('miuchi.role', 'guest');
                        guest = Guest(code, String(data.name || 'ななし').slice(0, 12), data.token, data.deck || null, res => {
                            if (!res.ok) guest = null;
                            cb(res);
                        });
                        break;
                    }
                    case 'action':
                        if (host) cb(host.action(data));
                        else if (guest) guest.action(data, cb);
                        else cb({ ok: false, error: '試合中じゃない' });
                        break;
                    case 'rematch':
                        if (host) host.rematch(); else if (guest) guest.rematch();
                        break;
                    case 'leave':
                        leaveAll();
                        LS.del('miuchi.role');
                        break;
                    case 'dev':
                        cb(host ? host.dev(data) : { ok: false });
                        break;
                }
            },
        };
    }

    window.MiuchiLink = { create };
})();
