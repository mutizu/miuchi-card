// crypto.js — 合言葉で鍵を作り、写真・カード（data.bin）と通信の中身を暗号化／復号する
//
// 公開版は誰でも開ける GitHub Pages に置く。写真もカードの名前も暗号化して置き、
// 合言葉を知っている人のブラウザの中でだけ元に戻す。
//   鍵 … PBKDF2-SHA256（meta.json の salt と回数）で合言葉から 256bit
//   暗号 … AES-256-GCM。データは [iv 12byte][暗号文＋認証タグ]
// 合言葉が違うと認証タグで弾かれる（＝合言葉の確認にもなる）。
(function () {
    'use strict';
    const enc = new TextEncoder(), dec = new TextDecoder();
    const b64 = buf => { let s = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
    const unb64 = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));

    let meta = null;
    async function getMeta() {
        if (!meta) meta = await (await fetch('meta.json', { cache: 'no-store' })).json();
        return meta;
    }

    async function importRaw(raw) {
        return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    }

    /** 合言葉 → { key, raw(base64) } */
    async function deriveKey(pass) {
        const m = await getMeta();
        const base = await crypto.subtle.importKey('raw', enc.encode(pass.normalize('NFKC').trim()), 'PBKDF2', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(m.salt), iterations: m.iter }, base, 256);
        return { key: await importRaw(bits), raw: b64(bits) };
    }

    async function keyFromRaw(raw) {
        return { key: await importRaw(unb64(raw)), raw };
    }

    async function decryptBytes(key, bytes) {
        return crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12));
    }

    /** data.bin を開く → { csv, photos: { ファイル名: blob URL } }。合言葉が違えば例外 */
    async function openData(key) {
        const bytes = new Uint8Array(await (await fetch('data.bin', { cache: 'no-store' })).arrayBuffer());
        const plain = await decryptBytes(key, bytes);
        const data = JSON.parse(dec.decode(plain));
        const photos = {};
        for (const [name, b] of Object.entries(data.photos || {})) {
            photos[name] = URL.createObjectURL(new Blob([unb64(b)], { type: name.endsWith('.png') ? 'image/png' : 'image/jpeg' }));
        }
        return { csv: data.csv, photos, patches: data.patches || [] };
    }

    /** 通信用: 物 → 暗号文（文字列） */
    async function seal(key, obj) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
        const out = new Uint8Array(12 + ct.byteLength);
        out.set(iv); out.set(new Uint8Array(ct), 12);
        return b64(out);
    }

    /** 通信用: 暗号文 → 物。読めなければ null（合言葉の違う人・壊れた通信） */
    async function open(key, str) {
        try { return JSON.parse(dec.decode(await decryptBytes(key, unb64(String(str))))); }
        catch { return null; }
    }

    /** 部屋ごとの中継の宛先名。合言葉を知らない人には部屋の合言葉からも辿れないようにする */
    async function roomId(raw, code) {
        const h = await crypto.subtle.digest('SHA-256', enc.encode(raw + ':room:' + code));
        return Array.from(new Uint8Array(h).subarray(0, 12), x => x.toString(16).padStart(2, '0')).join('');
    }

    window.MiuchiCrypto = { getMeta, deriveKey, keyFromRaw, openData, seal, open, roomId };
})();
