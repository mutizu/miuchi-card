// net.js — 公開の MQTT 中継サーバー越しに、暗号化した短い手紙をやり取りする（MAS BURGER と同じく自前のサーバーは持たない）
//
// ・中継サーバーは2か所に同時につなぎ、両方に送る。受け手は手紙の番号で重複を捨てる
//   （片方が落ちていても届く。どちらか一方にしかつながっていない相手とも話せる）
// ・中身は合言葉の鍵で暗号化する。中継サーバーの持ち主や、同じ宛先を覗いた人には読めない
// ・カードゲームなので手紙は1手に1〜2通。公開サーバーの流量上限（約10通/秒）には届かない
// ・手元（localhost）で開いたときは、同じサーバーの /mqtt（試験用の中継）だけを使う。?broker= でも指定できる
(function () {
    'use strict';
    const params = new URLSearchParams(location.search);
    const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    const PUBLIC = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
    const BROKERS = params.get('broker') ? [params.get('broker')]
        : LOCAL ? [(location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/mqtt'] : PUBLIC;
    const DBG = params.get('netdebug') === '1' ? (...a) => console.log('[net]', ...a) : () => { };

    /**
     * つなぐ。key は MiuchiCrypto の鍵（{ key }）
     * 戻り値: { sub(topic, fn), unsub(topic), pub(topic, obj), onStatus(fn), connected(), close() }
     */
    function connect(cryptoKey) {
        const me = Math.random().toString(36).slice(2, 10);
        let seq = 0;
        const handlers = new Map();   // topic -> fn(obj)
        const seen = new Map();       // 送り主 -> Set(番号)（重複を捨てる）
        const statusFns = [];
        const clients = BROKERS.map(url => {
            const c = mqtt.connect(url, {
                clientId: 'miuchi_' + me + '_' + Math.random().toString(36).slice(2, 6),
                keepalive: 30, reconnectPeriod: 2000, connectTimeout: 8000, clean: true,
            });
            c.on('connect', () => {
                DBG('connected', url);
                for (const t of handlers.keys()) c.subscribe(t, { qos: 1 });
                fire();
            });
            c.on('close', () => { DBG('closed', url); fire(); });
            c.on('error', e => DBG('error', url, e && e.message));
            c.on('message', (topic, payload) => receive(topic, payload));
            return c;
        });

        // 復号は非同期なので、届いた順に1通ずつ処理する（順番が入れ替わらないように）
        let chain = Promise.resolve();
        function receive(topic, payload) {
            chain = chain.then(async () => {
                const fn = handlers.get(topic);
                if (!fn) return;
                const m = await MiuchiCrypto.open(cryptoKey.key, payload.toString());
                if (!m || m.from === me) return; // 読めない（合言葉違い）・自分の手紙
                let set = seen.get(m.from);
                if (!set) { set = new Set(); seen.set(m.from, set); }
                if (set.has(m.n)) return;
                set.add(m.n);
                if (set.size > 400) set.delete(set.values().next().value);
                DBG('recv', topic, m.body && m.body.t);
                try { fn(m.body); } catch (e) { console.error(e); }
            }).catch(e => console.error(e));
        }

        function connected() { return clients.some(c => c.connected); }
        let last = null;
        function fire() {
            const now = connected();
            if (now === last) return;
            last = now;
            statusFns.forEach(f => f(now));
        }

        return {
            id: me,
            sub(topic, fn) {
                handlers.set(topic, fn);
                clients.forEach(c => c.connected && c.subscribe(topic, { qos: 1 }));
            },
            unsub(topic) {
                handlers.delete(topic);
                clients.forEach(c => c.connected && c.unsubscribe(topic));
            },
            async pub(topic, body) {
                const payload = await MiuchiCrypto.seal(cryptoKey.key, { from: me, n: ++seq, body });
                // つながっていない中継にも積んでおく（mqtt.js がつながりしだい送る）
                clients.forEach(c => c.publish(topic, payload, { qos: 1 }));
                DBG('send', topic, body && body.t);
            },
            onStatus(fn) { statusFns.push(fn); fn(connected()); },
            connected,
            close() { clients.forEach(c => c.end(true)); },
        };
    }

    window.MiuchiNet = { connect, brokers: BROKERS };
})();
