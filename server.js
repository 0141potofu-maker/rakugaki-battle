const path = require('path');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// ---------- ゲーム設定(サーバーが正) ----------
const TICK = 60;
const DT = 1 / TICK;
const SEND_EVERY = 2; // 2tickごとに送信 = 30回/秒
const MAX_PLAYERS = 4;
const SCALE = 0.8; // 描いた絵の1ピクセル = ゲーム内の0.8

const STAGE = { w: 1800, top: 0, depth: 300, wall: 180 }; // 終点風。上面が y=0、wallは垂直な側面の高さ
const BLAST = { x: 1900, top: -1500, bottom: 1100 }; // これを超えたら撃墜
const PHYS = {
  run: 430,
  groundAcc: 3200,
  airAcc: 1800,
  groundFric: 3600,
  airFric: 500,
  gravity: 2600,
  maxFall: 1200,
  jump: 1139,    // ジャンプの高さが約1.5倍になる強さ
  airJump: 1004,
};

const STOCKS = 3;           // 残機
const RESPAWN_FRAMES = 90;  // 撃墜されてから復活するまで(1.5秒)
const INV_FRAMES = 150;     // 復活してからの無敵(2.5秒)
const BUFF_FRAMES = 1200;   // 水色の強化の長さ(20秒)
const NCOLORS = 13;         // ペンの色の数(赤 青 黄 白 黒 灰 橙 水 緑 紫 茶 桃 黄緑)

// ---------- プレイヤー ----------
function makePlayer(slot) {
  return {
    slot,
    ws: null,
    active: false, // 絵を出して、試合に参加している
    rig: null,     // 描いた絵(からだ+手足のパーツ)
    hb: [0, 0, 56, 84], // 食らい判定(からだだけ。手足はふくまない)
    limbs: [],     // 手足の大きさ(攻撃判定に使う)
    bw: 56, bh: 84, // キャラの大きさ(ゲーム内)
    area: 0,        // 塗ったピクセル数(体重・速さに使う)
    colors: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // 色ごとのピクセル数(赤 青 黄 白 黒 灰 橙 水 緑 紫)
    weight: 100,    // 体重(重いほど吹っ飛びにくい)
    speedMul: 1,    // 移動の速さの倍率
    gravMul: 1,     // 重力の倍率
    handR: 18,      // 手の大きさ(攻撃判定の大きさになる)
    footR: 18,      // 足の大きさ(攻撃判定の大きさになる)
    colSp: 0,       // 必殺技の色(0赤 1青 2黄 3白 4黒 5灰 6橙 7水 8緑 9紫)
    colNm: 0,       // 通常攻撃の色
    airSp: false,   // 空中必殺を使った(着地・崖つかまりで回復)
    fxAcc: [],      // 技の見た目(当たり判定の形)
    x: 0, y: 0, vx: 0, vy: 0,
    f: 1,          // 向き 1=右 -1=左
    g: true,       // 接地
    airJump: false, // 空中ジャンプ使用済み
    prevJ: false,
    prevL: false,
    prevR: false,
    prevA: false,
    prevB: false,
    hang: 0,   // 崖につかまり中: -1=左の崖 1=右の崖 0=なし
    hangT: 0,  // つかまっているフレーム数
    cd: 0,     // 崖につかまれるようになるまでのフレーム数
    dmg: 0,    // 蓄積ダメージ(%)
    stocks: STOCKS,
    life: 0,   // 0=戦っている 1=復活待ち 2=脱落
    respT: 0,  // 復活までのフレーム数
    inv: 0,    // 無敵のフレーム数
    buff: 0,   // 水色の強化が、あと何フレーム続くか
    stun: 0,   // のけぞりのフレーム数
    atk: null, // 技を出している間の状態 {mv, t, hit, col, d, end}
    ko: false, // 撃墜されたばかり
    vote: false, // 「もういちど」を押した
    input: { l: 0, r: 0, j: 0, a: 0, b: 0 },
  };
}

// 手足の大きさ(ピクセルの数)から、攻撃判定の半径を決める
const limbR = (a) => Math.max(18, Math.min(72, Math.sqrt(a / Math.PI) * SCALE * 1.4 + 12));

// 面積から体重・速さ、手足の大きさから攻撃判定の大きさ、色の割合から技を決める
function applyBody(p) {
  const lo = Math.log(400);
  const hi = Math.log(40000);
  const t = Math.max(0, Math.min(1, (Math.log(Math.max(p.area, 1)) - lo) / (hi - lo)));
  p.weight = 70 + 70 * t;          // 70(軽い)〜140(重い)
  p.speedMul = 1.35 - 0.65 * t;    // 1.35(速い)〜0.7(遅い)
  p.gravMul = 0.92 + 0.2 * t;      // 重いほど速く落ちる

  const biggest = (k) => {
    const v = p.limbs.filter((l) => l.k === k).map((l) => l.a);
    return v.length ? Math.max(...v) : 0;
  };
  const ha = biggest('h');
  const fa = biggest('f');
  p.handR = ha ? limbR(ha) : 18;
  p.footR = fa ? limbR(fa) : 18;

  // いちばん多い色が必殺技、2番目に多い色が通常攻撃(同じ数なら 赤→青→黄→白→黒 の順)
  const order = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].sort((x, y) => p.colors[y] - p.colors[x] || x - y);
  p.colSp = order[0];
  p.colNm = p.colors[order[1]] > 0 ? order[1] : order[0];
  p.colSt = p.colors[order[2]] > 0 ? order[2] : order[0]; // 強攻撃: 3番目に多い色(なければ1番目)
}

function resetFighter(p) {
  p.dmg = 0;
  p.stocks = STOCKS;
  p.life = 0;
  p.respT = 0;
  p.inv = 0;
  p.buff = 0;
  p.vote = false;
}

function spawn(p, fromAir) {
  p.x = -300 + p.slot * 200;
  p.y = fromAir ? -450 : STAGE.top;
  p.vx = 0;
  p.vy = 0;
  p.g = !fromAir;
  p.airJump = false;
  p.prevJ = false;
  p.prevL = false;
  p.prevR = false;
  p.prevA = false;
  p.prevB = false;
  p.airSp = false;
  p.fxAcc = [];
  p.hang = 0;
  p.hangT = 0;
  p.cd = 0;
  p.stun = 0;
  p.atk = null;
  p.ko = false;
}

function respawn(p) {
  spawn(p, true);
  p.dmg = 0;
  p.inv = INV_FRAMES;
  p.life = 0;
}

// 撃墜されたとき
function koPlayer(r, p, events) {
  p.ko = false;
  events.push({
    k: 'ko',
    x: Math.max(-BLAST.x, Math.min(BLAST.x, p.x)),
    y: Math.max(BLAST.top, Math.min(BLAST.bottom, p.y)),
  });
  if (r.versus) p.stocks--;
  p.hang = 0;
  p.atk = null;
  p.stun = 0;
  p.buff = 0;
  p.vx = 0;
  p.vy = 0;
  if (p.stocks > 0 || !r.versus) {
    p.life = 1;
    p.respT = RESPAWN_FRAMES;
  } else {
    p.life = 2; // 残機がなくなった
  }
}

// ---------- 当たり判定 ----------
// 食らい判定(からだだけ。手足はふくまない)。左向きのときは左右反転
function hurtRect(p) {
  const hx = p.hb[0], hy = p.hb[1], hw = p.hb[2], hh = p.hb[3];
  const x0 = p.f >= 0 ? p.x - p.bw / 2 + hx : p.x + p.bw / 2 - hx - hw;
  const y0 = p.y - p.bh + hy;
  return { x0, y0, x1: x0 + hw, y1: y0 + hh };
}

function circleHitsRect(cx, cy, R, r) {
  const nx = Math.max(r.x0, Math.min(cx, r.x1));
  const ny = Math.max(r.y0, Math.min(cy, r.y1));
  return (cx - nx) ** 2 + (cy - ny) ** 2 <= R * R;
}

// 形(円・四角・線)が、食らい判定の四角に当たっているか
function shapeHitsRect(sh, r) {
  if (sh.k === 'c') return circleHitsRect(sh.x, sh.y, sh.r, r);
  if (sh.k === 'l') {
    // 線(ツル): 線にそって、小さな円をならべて調べる
    const len = Math.hypot(sh.x1 - sh.x0, sh.y1 - sh.y0);
    const n = Math.max(1, Math.ceil(len / 12));
    for (let i = 0; i <= n; i++) {
      const px = sh.x0 + ((sh.x1 - sh.x0) * i) / n;
      const py = sh.y0 + ((sh.y1 - sh.y0) * i) / n;
      if (circleHitsRect(px, py, sh.w / 2, r)) return true;
    }
    return false;
  }
  return !(sh.x1 < r.x0 || sh.x0 > r.x1 || sh.y1 < r.y0 || sh.y0 > r.y1);
}

// 当たったときに、エフェクトを出す場所
function hitPoint(sh, q) {
  if (sh.k === 'c') return { x: sh.x, y: sh.y, cx: sh.x };
  if (sh.k === 'l') {
    // 線の上で、相手にいちばん近い点
    const dx = sh.x1 - sh.x0, dy = sh.y1 - sh.y0;
    const L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((q.x - sh.x0) * dx + (q.y - q.bh * 0.5 - sh.y0) * dy) / L2));
    return { x: sh.x0 + dx * t, y: sh.y0 + dy * t, cx: sh.x0 };
  }
  return {
    x: Math.max(sh.x0, Math.min(q.x, sh.x1)),
    y: Math.max(sh.y0, Math.min(q.y - q.bh * 0.5, sh.y1)),
    cx: (sh.x0 + sh.x1) / 2,
  };
}

// 灰色のカウンター: 構えている間に攻撃を受けたら、ダメージなしで止めて、反撃にうつる
// att は攻撃した人(弾のときは null)。hx,hy は当たった場所
function tryCounter(att, q, hx, events) {
  const a = q.atk;
  if (!a || !a.mv.counter || a.d.counterDone) return false;
  if (a.t < a.mv.counter[0] || a.t > a.mv.counter[1]) return false;
  a.d.counterDone = true;
  q.f = hx >= q.x ? 1 : -1; // 攻撃が来たほうを向く
  a.t = a.mv.counterJump;   // 反撃の動きへ
  a.end = a.mv.counterEnd;
  q.inv = Math.max(q.inv, 24); // 反撃のあいだは、つづけて攻撃されない
  events.push({ k: 'ctr', x: +hx.toFixed(1), y: +(q.y - q.bh * 0.5).toFixed(1) });
  return true;
}

// 攻撃が当たったとき: ダメージを増やして、吹っ飛ばす
// h = {dmg, bkb(基本の強さ), kbg(ダメージによる増え方), ang(角度。上が正、下が負)}
function applyHit(att, tgt, hx, hy, h, events, o) {
  tgt.dmg = Math.min(999, tgt.dmg + h.dmg);
  if (h.heal && att && att.slot !== undefined) att.dmg = Math.max(0, att.dmg - h.heal); // 当たると回復する技(桃色)
  const kb = Math.min(1800, h.bkb + tgt.dmg * h.kbg * (100 / tgt.weight)); // ダメージが多いほど、軽いほど飛ぶ
  const ang = (h.ang * Math.PI) / 180;
  if (o.carry) {
    // 連続ヒット: 相手を技の動きに引きつける
    tgt.vx = o.carry.vx;
    tgt.vy = o.carry.vy;
    tgt.stun = 6;
  } else {
    const dirX = o.dirX !== undefined ? o.dirX : att.f;
    tgt.vx = dirX * kb * Math.cos(ang);
    tgt.vy = -kb * Math.sin(ang);
    tgt.stun = Math.min(52, Math.floor(kb / 24));
  }
  tgt.g = false;
  tgt.hang = 0;
  tgt.atk = null;
  tgt.airSp = false; // 攻撃を受けたら、空中必殺が回復する
  // 当たった瞬間の、ほんの少しの止まり(ヒットストップ)。強い技ほど長い。連続ヒットの1発ごとは止めない
  const lag = o.carry || h.dmg <= 1 ? 0 : Math.min(12, Math.round(2 + h.dmg * 0.5));
  if (lag > 0) {
    tgt.freeze = Math.max(tgt.freeze || 0, lag);
    if (att && att.slot !== undefined) att.freeze = Math.max(att.freeze || 0, lag);
  }
  events.push({ k: 'hit', x: +hx.toFixed(1), y: +hy.toFixed(1), c: o.col, d: h.dmg, kb: o.carry ? 0 : Math.round(kb) });
}

// ---------- 技 ----------
// 技の名前は「色 + 通常n/必殺s + 地上g/空中a」。例: rng=赤の通常・地上、ksa=黒の必殺・空中
const COLOR_KEYS = ['r', 'b', 'y', 'w', 'k', 'g', 'o', 'c', 'e', 'p', 'u', 'q', 'z']; // 赤 青 黄 白 黒 灰 橙 水 緑 紫 茶 桃 黄緑
const H = (dmg, bkb, kbg, ang) => ({ dmg, bkb, kbg, ang });
const JAB = H(1, 70, 0, 25); // 連続ヒットの、1発ごとの弱い当たり

function pickR(p, type) {
  if (type === 'h') return p.handR;
  if (type === 'f') return p.footR;
  return Math.max(p.handR, p.footR);
}

const circ = (x, y, r) => ({ k: 'c', x, y, r });
const rect = (x0, y0, x1, y1) => ({ k: 'r', x0, y0, x1, y1 });
const line = (x0, y0, x1, y1, w) => ({ k: 'l', x0, y0, x1, y1, w }); // ツル(太さw)
const frontX = (p, k) => p.x + p.f * (p.bw / 2 + k); // からだの前
const midY = (p) => p.y - p.bh * 0.55;                // 胸の高さ
const inWin = (t, from, len) => t > from && t <= from + len; // fromの次のフレームから、len フレームのあいだ

// 形を、見た目用の短い配列にする([0,x,y,r,色] か [1,x0,y0,x1,y1,色] か [2,x0,y0,x1,y1,太さ,色])
function packShape(sh, col) {
  const q = (v) => Math.round(v);
  if (sh.k === 'c') return [0, q(sh.x), q(sh.y), q(sh.r), col];
  if (sh.k === 'l') return [2, q(sh.x0), q(sh.y0), q(sh.x1), q(sh.y1), q(sh.w), col];
  return [1, q(sh.x0), q(sh.y0), q(sh.x1), q(sh.y1), col];
}

// 技の中から使う道具(当たり判定を出す・弾を出す)
function makeFx(p, env) {
  const a = p.atk;
  return {
    hit(id, shape, h, o) {
      o = o || {};
      p.fxAcc.push(packShape(shape, a.col));
      if (p.fxAcc.length > 10) p.fxAcc.shift();
      for (const q of env.others) {
        if (q === p || q.life !== 0 || q.inv > 0 || q.hang) continue;
        const key = q.slot + ':' + id; // 同じ技で、同じ相手には1つの id につき1回だけ当たる
        if (a.hit.includes(key)) continue;
        if (!shapeHitsRect(shape, hurtRect(q))) continue;
        a.hit.push(key);
        const pt = hitPoint(shape, q);
        if (tryCounter(p, q, pt.x, env.events)) continue;
        applyHit(p, q, pt.x, pt.y, h, env.events, {
          dirX: o.away ? (q.x >= pt.cx ? 1 : -1) : p.f,
          carry: o.carry,
          col: a.col,
        });
      }
    },
    // 当たり判定なしで、見た目だけ出す(瞬間移動のあとなど)
    show(shape) {
      p.fxAcc.push(packShape(shape, a.col));
      if (p.fxAcc.length > 10) p.fxAcc.shift();
    },
    proj(o) {
      env.projs.push(Object.assign({ owner: p.slot, col: a.col, life: 60, shape: 0 }, o));
    },
    env,
  };
}

// 決まった時間のあいだ、当たり判定が出る近接技
function melee(o) {
  return {
    style: o.style, total: o.total, lockJump: o.lockJump, ctl: o.ctl,
    act(p, t, fx) {
      if (inWin(t, o.startup, o.active)) fx.hit('a', o.shape(p, pickR(p, o.r)), o.hit, o.opt);
      if (o.post) o.post(p, t);
    },
  };
}

// 白: 連続ヒットで上昇(地上は最後に吹き飛ばす)
function rise(ground) {
  return {
    style: 'rise', total: ground ? 62 : 56, lockJump: true,
    ctl: (p, t) => {
      const mx = ((p.input.r ? 1 : 0) - (p.input.l ? 1 : 0)) * 200; // 左右に少し動ける(150を大きくすると、よく動く)
      return t <= 8 ? { vx: 0, vy: 0 } : t <= 44 ? { vx: mx, vy: -540 } : null;
    },
    act(p, t, fx) {
      const R = pickR(p, 'hf');
      if (t > 8 && t <= 44 && (t - 9) % 4 === 0) {
        fx.hit('m' + t, circ(p.x + p.f * p.bw * 0.2, p.y - p.bh * 0.55, R * 0.9 + p.bh * 0.25), JAB, { carry: { vx: p.vx, vy: -540 } });
      }
      if (t >= 45 && t <= 52) {
        fx.hit('fin', circ(p.x + p.f * R * 0.2, p.y - p.bh * 0.4, R * 1.2 + p.bh * 0.45), ground ? H(5, 500, 14, 70) : H(2, 250, 6, 80), { away: true });
      }
    },
  };
}

const MOVES = {
  // ===== 赤(火) =====
  // 通常・地上: 火のパンチ
  rng: melee({
    style: 'punch', total: 24, startup: 5, active: 6, r: 'h',
    shape: (p, R) => circ(frontX(p, R * 0.5), midY(p), R), hit: H(8, 300, 10, 40),
  }),
  // 通常・空中: 火を纏って回転
  rna: melee({
    style: 'spin', total: 34, startup: 4, active: 24, r: 'hf',
    shape: (p, R) => circ(p.x, p.y - p.bh / 2, Math.max(p.bw, p.bh) / 2 + R * 0.5),
    hit: H(9, 280, 10, 50), opt: { away: true },
  }),
  // 必殺・地上: 火を纏って突進
  rsg: melee({
    style: 'dash', total: 60, lockJump: true, startup: 8, active: 18, r: 'hf',
    ctl: (p, t) => (t <= 8 ? { vx: 0 } : t <= 26 ? { vx: p.f * 880 } : null),
    shape: (p, R) => circ(frontX(p, R * 0.2), p.y - p.bh * 0.5, R * 0.9 + p.bh * 0.25),
    hit: H(12, 380, 13, 35),
  }),
  // 必殺・空中: 火を纏って上昇
  rsa: melee({
    style: 'up', total: 44, lockJump: true, startup: 6, active: 24, r: 'hf',
    ctl: (p, t) => (t <= 6 ? { vx: 0, vy: 0 } : t <= 30 ? { vx: p.f * 120, vy: -880 } : null),
    shape: (p, R) => circ(p.x, p.y - p.bh * 0.5, p.bh * 0.5 + R * 0.4),
    hit: H(10, 350, 11, 80), opt: { away: true },
  }),

  // ===== 青(水) =====
  // 通常・地上: 水のキック
  bng: melee({
    style: 'kick', total: 26, startup: 7, active: 7, r: 'f',
    shape: (p, R) => circ(frontX(p, R * 0.5), p.y - p.bh * 0.25, R), hit: H(8, 300, 10, 35),
  }),
  // 通常・空中: メテオ(下に叩きつける)
  bna: melee({
    style: 'kickdown', total: 32, startup: 9, active: 9, r: 'f',
    shape: (p, R) => circ(p.x + p.f * p.bw * 0.1, p.y + R * 0.2, R), hit: H(10, 240, 8, -75),
  }),
  // 必殺・地上: 水の弾を飛ばす
  bsg: {
    style: 'shoot', total: 48,
    act(p, t, fx) {
      if (t === 10) {
        const R = pickR(p, 'h');
        fx.proj({ x: frontX(p, R * 0.5), y: midY(p), vx: p.f * 720, vy: 0, r: R * 0.7 + 8, life: 70, hit: H(9, 260, 9, 30), dx: p.f });
      }
    },
  },
  // 必殺・空中: 水の弾を下に飛ばして、その反動で上昇
  bsa: {
    style: 'shootdown', total: 40, lockJump: true,
    ctl: (p, t) => (t >= 8 && t <= 11 ? { vy: -1200 } : null),
    act(p, t, fx) {
      if (t === 8) {
        const R = pickR(p, 'h');
        fx.proj({ x: p.x, y: p.y - p.bh * 0.2, vx: 0, vy: 800, r: R * 0.7 + 8, life: 45, hit: H(7, 200, 8, -65), dx: p.f });
      }
    },
  },

  // ===== 黄(雷) =====
  // 通常・地上: 少し前進しながら雷のキック
  yng: melee({
    style: 'kick', total: 28, startup: 6, active: 8, r: 'f',
    ctl: (p, t) => (t > 5 && t <= 15 ? { vx: p.f * 320 } : null),
    shape: (p, R) => circ(frontX(p, R * 0.5), p.y - p.bh * 0.25, R), hit: H(8, 300, 10, 40),
  }),
  // 通常・空中: 上に雷を放つ
  yna: melee({
    style: 'up', total: 30, startup: 7, active: 7, r: 'h',
    shape: (p, R) => {
      const w = Math.max(p.bw * 0.9, R * 2 + 10);
      return rect(p.x - w / 2, p.y - p.bh - 170, p.x + w / 2, p.y - p.bh * 0.4);
    },
    hit: H(9, 300, 10, 85), opt: { away: true },
  }),
  // 必殺・地上: 左右の地面に落雷
  ysg: {
    style: 'charge', total: 65,
    act(p, t, fx) {
      const a = p.atk;
      if (t === 14) {
        const D = p.bw / 2 + 130;
        a.d.xs = [p.x - D, p.x + D];
      }
      if (t > 14 && t <= 22 && a.d.xs) {
        const w = 60 + pickR(p, 'hf') * 0.6;
        a.d.xs.forEach((x, i) => fx.hit('s' + i, rect(x - w / 2, p.y - 420, x + w / 2, p.y + 8), H(11, 330, 11, 70), { away: true }));
      }
    },
  },
  // 必殺・空中: 向いている方向の斜め上に、高速で突進
  ysa: melee({
    style: 'dash', total: 36, lockJump: true, startup: 6, active: 16, r: 'hf',
    ctl: (p, t) => (t <= 6 ? { vx: 0, vy: 0 } : t <= 22 ? { vx: p.f * 1500, vy: -850 } : null),
    shape: (p, R) => circ(p.x + p.f * p.bw * 0.25, p.y - p.bh * 0.5, R * 0.9 + p.bh * 0.25),
    hit: H(9, 320, 10, 45),
    post: (p, t) => { if (t === 23) { p.vx *= 0.4; p.vy *= 0.4; } },
  }),

  // ===== 白(連続ヒット) =====
  // 通常・地上: 連続パンチ
  wng: {
    style: 'rapid', total: 46,
    act(p, t, fx) {
      const R = pickR(p, 'h');
      for (let k = 0; k < 5; k++) {
        if (t >= 5 + 5 * k && t <= 7 + 5 * k) fx.hit('j' + k, circ(frontX(p, R * 0.5), midY(p), R), JAB);
      }
      if (t >= 32 && t <= 36) fx.hit('fin', circ(frontX(p, R * 0.7), midY(p), R * 1.1), H(3, 300, 8, 40));
    },
  },
  // 通常・空中: 連続ヒットの急降下
  wna: {
    style: 'dive', total: 44, lockJump: true,
    ctl: (p, t) => {
      const d = p.atk.d;
      if (d.landed) return { vx: 0 };
      if (t < 8) return { vx: 0, vy: 0 };
      if (t <= 34) return { vx: p.f * 140, vy: 1000 };
      return null;
    },
    act(p, t, fx) {
      const a = p.atk;
      const d = a.d;
      const R = pickR(p, 'f');
      if (!d.landed && t >= 8 && t <= 34) {
        if (p.g) {
          d.landed = true; // 着地したら、最後の一撃
          fx.hit('fin', circ(p.x + p.f * R * 0.3, p.y - R * 0.4, R * 1.2), H(3, 300, 8, 55));
          a.end = t + 10;
        } else if ((t - 8) % 4 === 0) {
          fx.hit('m' + t, circ(p.x + p.f * p.bw * 0.15, p.y - p.bh * 0.1, R + 10), JAB, { carry: { vx: 0, vy: 900 } });
        }
      }
    },
  },
  // 必殺・地上: 連続ヒットで上昇して、最後に吹き飛ばす
  wsg: rise(true),
  // 必殺・空中: 連続ヒットで上昇
  wsa: rise(false),

  // ===== 黒(溜め・重い一撃) =====
  // 通常・地上: アッパー
  kng: melee({
    style: 'upper', total: 30, startup: 6, active: 7, r: 'h',
    shape: (p, R) => circ(frontX(p, R * 0.3), p.y - p.bh * 0.85, R * 1.1), hit: H(9, 330, 11, 80),
  }),
  // 通常・空中: 向いている方向に蹴る
  kna: melee({
    style: 'kick', total: 28, startup: 7, active: 7, r: 'f',
    shape: (p, R) => circ(frontX(p, R * 0.5), p.y - p.bh * 0.35, R * 1.05), hit: H(9, 320, 11, 30),
  }),
  // 必殺・地上: 溜めてパンチ(約1秒溜める)
  ksg: {
    style: 'punch', chargeT: 60, total: 80, lockJump: true,
    ctl: (p, t) => (t <= 60 ? { vx: 0 } : null),
    act(p, t, fx) {
      if (inWin(t, 60, 12)) {
        const R = pickR(p, 'h');
        fx.hit('a', circ(frontX(p, R * 0.6), midY(p), R * 1.3 + 10), H(30, 450, 16, 35));
      }
    },
  },
  // 必殺・空中: 溜めて横に突進(約0.7秒溜める)
  ksa: {
    style: 'dash', chargeT: 42, total: 76, lockJump: true,
    ctl: (p, t) => (t <= 42 ? { vx: 0, vy: 100 } : t <= 62 ? { vx: p.f * 1750, vy: -200 } : null),
    act(p, t, fx) {
      if (inWin(t, 42, 20)) {
        const R = pickR(p, 'hf');
        fx.hit('a', circ(p.x + p.f * p.bw * 0.25, p.y - p.bh * 0.5, R + p.bh * 0.3), H(20, 420, 14, 35));
      }
      if (t === 63) p.vx *= 0.3;
    },
  },
  // ===== 灰色(パンチ・キック・カウンター) =====
  // 通常・地上: パンチ
  gng: melee({
    style: 'punch', total: 20, startup: 4, active: 5, r: 'h',
    shape: (p, R) => circ(frontX(p, R * 0.5), midY(p), R), hit: H(8, 280, 9, 38),
  }),
  // 通常・空中: 左右にパンチとキック(パンチのあと、うしろを向いてキック)
  gna: {
    style: 'punch', total: 28, segs: [{ to: 13, style: 'punch' }, { to: 28, style: 'kick' }],
    act(p, t, fx) {
      if (inWin(t, 4, 5)) fx.hit('p', circ(frontX(p, pickR(p, 'h') * 0.5), midY(p), pickR(p, 'h')), H(8, 260, 8, 40));
      if (t === 13) p.f = -p.f;
      if (inWin(t, 13, 6)) fx.hit('k', circ(frontX(p, pickR(p, 'f') * 0.5), p.y - p.bh * 0.35, pickR(p, 'f')), H(9, 300, 10, 40));
    },
  },
  // 必殺・地上: カウンター(構えている間に攻撃を受けると、止めて反撃する)
  gsg: {
    style: 'counter', total: 70, lockJump: true,
    counter: [4, 36], counterJump: 36, counterEnd: 50, // 4〜36フレーム目が受け付け時間
    animOf: (a, t) => (a.d.counterDone && t > 36 ? { ms: 'punch', at: t - 36, tt: 14 } : { ms: 'counter', at: Math.min(t, 36), tt: 36 }),
    ctl: (p, t) => ({ vx: 0 }),
    act(p, t, fx) {
      const a = p.atk;
      if (a.d.counterDone && inWin(t, 36, 10)) {
        const R = pickR(p, 'h');
        fx.hit('c', circ(p.x, p.y - p.bh * 0.5, p.bw / 2 + R * 1.4 + 30), H(14, 420, 14, 40));
      }
    },
  },
  // 必殺・空中: 斜め上に回転しながら移動
  gsa: melee({
    style: 'spin', total: 40, lockJump: true, startup: 5, active: 18, r: 'hf',
    ctl: (p, t) => (t <= 5 ? { vx: 0, vy: 0 } : t <= 23 ? { vx: p.f * 760, vy: -760 } : null),
    shape: (p, R) => circ(p.x, p.y - p.bh / 2, Math.max(p.bw, p.bh) / 2 + R * 0.5),
    hit: H(9, 300, 10, 50), opt: { away: true },
    post: (p, t) => { if (t === 24) { p.vx *= 0.4; p.vy *= 0.4; } },
  }),

  // ===== オレンジ(連続技・衝撃波) =====
  // 通常・地上: パンチとキックの2連撃
  ong: {
    style: 'punch', total: 30, segs: [{ to: 12, style: 'punch' }, { to: 30, style: 'kick' }],
    ctl: (p, t) => (t >= 12 && t <= 20 ? { vx: p.f * 220 } : null),
    act(p, t, fx) {
      if (inWin(t, 4, 5)) fx.hit('p', circ(frontX(p, pickR(p, 'h') * 0.5), midY(p), pickR(p, 'h')), H(4, 110, 0, 25));
      if (inWin(t, 14, 6)) fx.hit('k', circ(frontX(p, pickR(p, 'f') * 0.5), p.y - p.bh * 0.3, pickR(p, 'f')), H(5, 300, 10, 40));
    },
  },
  // 通常・空中: 連続ヒットの突進
  ona: {
    style: 'dash', total: 43, lockJump: true,
    ctl: (p, t) => (t <= 6 ? { vx: 0, vy: 0 } : t <= 28 ? { vx: p.f * 720, vy: 0 } : null),
    act(p, t, fx) {
      const R = pickR(p, 'hf');
      if (t > 6 && t <= 28 && (t - 7) % 4 === 0) {
        fx.hit('m' + t, circ(p.x + p.f * p.bw * 0.3, p.y - p.bh * 0.5, R * 0.9 + p.bh * 0.25), JAB, { carry: { vx: p.f * 720, vy: 0 } });
      }
      if (t === 29) p.vx *= 0.3;
      if (t >= 29 && t <= 33) fx.hit('fin', circ(p.x + p.f * p.bw * 0.35, p.y - p.bh * 0.5, R * 1.1 + p.bh * 0.25), H(2, 300, 8, 40));
    },
  },
  // 必殺・地上: 地面を叩いて、左右に衝撃波
  osg: {
    style: 'slam', total: 55, segs: [{ to: 14, style: 'charge' }, { to: 48, style: 'slam' }],
    act(p, t, fx) {
      const R = pickR(p, 'h');
      if (t === 14) {
        for (const side of [-1, 1]) {
          fx.proj({ x: p.x + side * (p.bw / 2 + 10), y: p.y - 22, vx: side * 650, vy: 0, r: R * 0.6 + 14, life: 55, hit: H(9, 340, 11, 55), dx: side, shape: 2, ground: true });
        }
      }
    },
  },
  // 必殺・空中: 斜め上に移動して、反対側の斜め下に衝撃波
  osa: {
    style: 'dash', total: 38, lockJump: true, segs: [{ to: 21, style: 'dash' }, { to: 38, style: 'shootdown' }],
    ctl: (p, t) => (t <= 5 ? { vx: 0, vy: 0 } : t <= 20 ? { vx: p.f * 1150, vy: -1150 } : t <= 26 ? { vx: 0, vy: 0 } : null),
    act(p, t, fx) {
      if (t === 21) {
        const R = pickR(p, 'hf');
        fx.proj({ x: p.x, y: p.y - p.bh * 0.4, vx: -p.f * 500, vy: 500, r: R * 0.8 + 12, life: 55, hit: H(9, 320, 10, 35), dx: -p.f });
      }
    },
  },

  // ===== 水色(氷・強化) =====
  // 通常・地上: 蹴りながら突進
  cng: melee({
    style: 'kick', total: 35, startup: 5, active: 11, r: 'f',
    ctl: (p, t) => (t > 4 && t <= 16 ? { vx: p.f * 650 } : null),
    shape: (p, R) => circ(frontX(p, R * 0.5), p.y - p.bh * 0.25, R), hit: H(8, 300, 10, 40),
  }),
  // 通常・空中: 左右につららを生成して落とす
  cna: {
    style: 'up', total: 36,
    act(p, t, fx) {
      if (t === 10) {
        const R = pickR(p, 'h');
        for (const side of [-1, 1]) {
          fx.proj({ x: p.x + side * (p.bw / 2 + 90), y: p.y - p.bh - 170, vx: 0, vy: 700, r: R * 0.45 + 12, life: 70, hit: H(8, 250, 9, -45), dx: side, shape: 1 });
        }
      }
    },
  },
  // 必殺・地上(1回目): 約20秒間、水色のオーラで動きが速くなる
  csg: {
    style: 'charge', total: 30, lockJump: true,
    act(p, t) { if (t === 14) p.buff = BUFF_FRAMES; },
  },
  // 必殺・地上(強化中): 上昇する突進技
  csg2: melee({
    style: 'dash', total: 40, lockJump: true, startup: 6, active: 18, r: 'hf',
    ctl: (p, t) => (t <= 6 ? { vx: 0, vy: 0 } : t <= 24 ? { vx: p.f * 750, vy: -700 } : null),
    shape: (p, R) => circ(p.x + p.f * p.bw * 0.2, p.y - p.bh * 0.5, R * 0.9 + p.bh * 0.25),
    hit: H(10, 340, 11, 65), opt: { away: true },
    post: (p, t) => { if (t === 25) { p.vx *= 0.4; p.vy *= 0.4; } },
  }),
  // 必殺・空中: つららを生成しながら斜め上に移動
  csa: {
    style: 'dash', total: 42, lockJump: true,
    ctl: (p, t) => (t <= 5 ? { vx: 0, vy: 0 } : t <= 24 ? { vx: p.f * 550, vy: -550 } : null),
    act(p, t, fx) {
      const R = pickR(p, 'h');
      if (t >= 8 && t <= 23 && (t - 8) % 3 === 0) {
        fx.proj({ x: p.x, y: p.y - p.bh * 0.2, vx: 0, vy: 520, r: R * 0.4 + 10, life: 60, hit: H(4, 220, 8, -50), dx: p.f, shape: 1 });
      }
      if (t === 25) { p.vx *= 0.4; p.vy *= 0.4; }
    },
  },
  // ===== 緑(ツル・葉っぱ) =====
  // 通常・地上: ツルを前にのばす
  eng: {
    style: 'shoot', total: 55,
    act(p, t, fx) {
      const R = pickR(p, 'h');
      const L = 220 + R;
      const len = t <= 5 ? 0 : t <= 14 ? (L * (t - 5)) / 9 : t <= 18 ? L : 0; // のびて、もどる
      if (len > 0) {
        const x0 = p.x + p.f * (p.bw / 2) * 0.8;
        const y0 = midY(p);
        fx.hit('v', line(x0, y0, x0 + p.f * len, y0, R * 0.9 + 12), H(7, 280, 9, 38));
      }
    },
  },
  // 通常・空中: 上下左右にツルをのばして、全方位を攻撃
  ena: {
    style: 'up', total: 36,
    act(p, t, fx) {
      const R = pickR(p, 'h');
      const L = 170 + R;
      const len = t <= 6 ? 0 : t <= 12 ? (L * (t - 6)) / 6 : t <= 20 ? L : 0;
      if (len > 0) {
        const cx = p.x;
        const cy = p.y - p.bh * 0.5;
        const w = R * 0.8 + 10;
        // 4本のツル(同じ idなので、1回の技で1回だけ当たる)
        fx.hit('v', line(cx, cy, cx, cy - len, w), H(8, 300, 10, 85), { away: true });          // 上
        fx.hit('v', line(cx, cy, cx + len, cy, w), H(8, 300, 10, 40), { away: true });          // 右
        fx.hit('v', line(cx, cy, cx, cy + len, w), H(9, 240, 8, -65), { away: true });          // 下
        fx.hit('v', line(cx, cy, cx - len, cy, w), H(8, 300, 10, 40), { away: true });          // 左
      }
    },
  },
  // 必殺・地上: 葉っぱを3枚飛ばす
  esg: {
    style: 'shoot', total: 60,
    act(p, t, fx) {
      if (t === 10) {
        const R = pickR(p, 'h');
        for (const deg of [-18, 0, 18]) {
          const a = (deg * Math.PI) / 180;
          fx.proj({ x: frontX(p, R * 0.4), y: midY(p), vx: p.f * 600 * Math.cos(a), vy: -600 * Math.sin(a), r: R * 0.35 + 9, life: 55, hit: H(5, 230, 7, 35), dx: p.f, shape: 3 });
        }
      }
    },
  },
  // 必殺・空中: ツルをのばして、崖に届いたら、キャラも崖をつかむ
  esa: {
    style: 'shoot', total: 80, lockJump: true,
    ctl: (p, t) => {
      const d = p.atk.d;
      if (d.pull) {
        const dx = d.pull.x - p.x;
        const dy = d.pull.y - p.y;
        const dist = Math.hypot(dx, dy) || 1;
        return { vx: (dx / dist) * 1200, vy: (dy / dist) * 1200 }; // 崖へ引きよせられる
      }
      return t <= 5 ? { vx: 0, vy: 0 } : null;
    },
    act(p, t, fx) {
      const a = p.atk;
      const d = a.d;
      const half = STAGE.w / 2;
      const R = pickR(p, 'h');
      const L = 700;
      const w = R * 0.8 + 10;
      const ox = p.x;
      const oy = p.y - p.bh * 0.5;
      if (t === 6) {
        // 近くの崖があれば、そのほうへ。なければ、斜め上へ
        let best = null;
        for (const s of [-1, 1]) {
          const occupied = fx.env.occ[s] !== undefined && fx.env.occ[s] !== p.slot;
          const dist = Math.hypot(s * half - ox, STAGE.top - oy);
          if (!occupied && oy >= STAGE.top - 40 && dist <= L + 20 && (!best || dist < best.dist)) best = { s, dist };
        }
        if (best) {
          const dx = best.s * half - ox;
          const dy = STAGE.top - oy;
          const dd = Math.hypot(dx, dy) || 1;
          d.dir = { x: dx / dd, y: dy / dd };
          d.target = best;
        } else {
          d.dir = { x: p.f * Math.SQRT1_2, y: -Math.SQRT1_2 };
        }
        d.len = 0;
      }
      if (!d.dir) return;
      if (!d.pull && t >= 6 && t <= 22) {
        d.len = Math.min(L, (L * (t - 5)) / 10); // のびていく
        fx.hit('v', line(ox, oy, ox + d.dir.x * d.len, oy + d.dir.y * d.len, w), H(5, 220, 6, 50));
        if (d.target && d.len >= d.target.dist - 24) {
          const s = d.target.s;
          d.pull = { x: s * (half + p.bw / 2), y: STAGE.top + p.bh + 6, s }; // 崖をつかんだ!
          d.pullT = t;
        }
      }
      if (d.pull) {
        fx.show(line(ox, oy, d.target ? d.target.s * half : ox, STAGE.top, w)); // 崖までのツル
        if (Math.hypot(d.pull.x - p.x, d.pull.y - p.y) < 35 || t > d.pullT + 40) {
          // 崖につかまる
          const s = d.pull.s;
          p.hang = s;
          p.hangT = 0;
          p.airJump = false;
          p.airSp = false;
          p.atk = null;
          p.vx = 0;
          p.vy = 0;
          fx.env.occ[s] = p.slot;
        }
      }
    },
  },

  // ===== 紫(周囲・メテオ・瞬間移動) =====
  // 通常・地上: キャラのまわりに連続ヒット
  png: {
    style: 'spin', total: 44,
    act(p, t, fx) {
      const R = pickR(p, 'hf');
      const shape = circ(p.x, p.y - p.bh / 2, Math.max(p.bw, p.bh) / 2 + R * 0.5 + 10);
      if (t > 6 && t <= 30 && (t - 7) % 4 === 0) fx.hit('m' + t, shape, JAB, { carry: { vx: 0, vy: 0 } });
      if (t >= 31 && t <= 35) fx.hit('fin', shape, H(2, 300, 10, 45), { away: true });
    },
  },
  // 通常・空中: 下に紫の弾を放って、少し上昇
  pna: {
    style: 'shootdown', total: 40, lockJump: true,
    ctl: (p, t) => (t >= 7 && t <= 9 ? { vy: -730 } : null),
    act(p, t, fx) {
      if (t === 7) {
        const R = pickR(p, 'h');
        fx.proj({ x: p.x, y: p.y - p.bh * 0.2, vx: 0, vy: 760, r: R * 0.6 + 10, life: 45, hit: H(7, 200, 8, -65), dx: p.f });
      }
    },
  },
  // 必殺・地上: キャラのまわりに、紫のメテオが降ってくる
  psg: {
    style: 'charge', total: 100,
    act(p, t, fx) {
      const R = pickR(p, 'hf');
      const wave = t === 14 ? 1 : t === 20 ? 2 : t === 26 ? 3 : 0;
      if (wave) {
        for (const side of [-1, 1]) {
          fx.proj({ x: p.x + side * (wave * (p.bw / 2 + 70)), y: p.y - 520, vx: 0, vy: 900, r: R * 0.6 + 22, life: 40, hit: H(9, 260, 9, -70), dx: side, away: true });
        }
      }
    },
  },
  // 必殺・空中: 上に瞬間移動(発動までに左右ボタンを押していたら、そのほうへ斜めに)
  psa: {
    style: 'up', total: 42, lockJump: true,
    ctl: (p, t) => (t <= 24 ? { vx: 0, vy: 0 } : null),
    act(p, t, fx) {
      const d = p.atk.d;
      const hold = (p.input.r ? 1 : 0) - (p.input.l ? 1 : 0);
      if (hold) { d.dir = hold; d.dirT = t; } // 押した向きを覚える
      if (t === 20) {
        const dir = d.dir && t - d.dirT <= 6 ? d.dir : 0; // 発動の直前6フレーム(0.1秒)以内に押していたら、そのほうへ
        fx.show(circ(p.x, p.y - p.bh * 0.5, Math.max(p.bw, p.bh) * 0.6 + 14)); // 消えるところ
        p.y = Math.max(BLAST.top + 500, p.y - 540);                              // 上へ
        if (dir) p.x = Math.max(-BLAST.x + 200, Math.min(BLAST.x - 200, p.x + dir * 400)); // 左右ボタンのほうへ(斜め)
        p.vy = 0;
        p.inv = Math.max(p.inv, 14);
        fx.show(circ(p.x, p.y - p.bh * 0.5, Math.max(p.bw, p.bh) * 0.6 + 14));   // 現れるところ
      }
    },
  },
};

// ===== 和色(茶・桃・黄緑) =====
const GAS_HIT = H(1, 0, 0, 0); // ガスの弱いダメージ(1%)
const withHeal = (h, n) => Object.assign({}, h, { heal: n }); // 当たると、うった人が n% 回復する
Object.assign(MOVES, {
  // ===== 茶(根っこ) =====
  // 通常・地上: タネを飛ばす。当たったら、根っこがはえる
  ung: {
    style: 'shoot', total: 50,
    act(p, t, fx) {
      if (t === 10) {
        const R = pickR(p, 'h');
        addHz(fx, p, { k: 'seed', x: frontX(p, R * 0.5), y: midY(p), vx: p.f * 520, r: R * 0.4 + 8, life: 60, hit: {}, dmg: H(4, 200, 5, 40), root: { w: 70, h: 220, dmg: H(7, 320, 9, 80) } });
      }
    },
  },
  // 通常・空中: 下にタネを飛ばす。地面から、根っこがはえる
  una: {
    style: 'shootdown', total: 26,
    act(p, t, fx) {
      if (t === 9) {
        const R = pickR(p, 'h');
        addHz(fx, p, { k: 'seed', x: p.x, y: p.y - p.bh * 0.2, vy: 700, r: R * 0.4 + 8, life: 70, dmg: H(3, 150, 4, -60), root: { w: 70, h: 220, dmg: H(7, 320, 9, 80) } });
      }
    },
  },
  // 必殺・地上: 左右から、根っこがはえてくる(外がわから、中へ)
  usg: {
    style: 'charge', total: 100,
    act(p, t, fx) {
      const wave = t === 12 ? 360 : t === 20 ? 230 : t === 28 ? 100 : 0;
      if (wave) {
        for (const side of [-1, 1]) {
          spawnRoot(fx.env.hz, p.slot, p.atk.col, p.x + side * (p.bw / 2 + wave), { w: 70, h: 210, life: 34, dmg: H(9, 330, 11, 80) });
        }
      }
    },
  },
  // 必殺・空中: 上に上昇。上昇したあと、もう一度ボタンを押すと、急降下して、大きな根っこをはやす
  usa: {
    style: 'up', total: 100, lockJump: true,
    animOf: (a, t) => (a.d.dive ? { ms: 'dive', at: t - a.d.diveT, tt: 30 } : { ms: 'up', at: Math.min(t, 28), tt: 28 }),
    ctl: (p, t) => {
      const d = p.atk.d;
      if (d.dive) return d.landed ? { vx: 0, vy: 0 } : { vx: 0, vy: 1500 };
      return t <= 6 ? { vx: 0, vy: 0 } : t <= 24 ? { vx: p.f * 850, vy: -1200} : t <= 60 ? { vx: 0, vy: 0 } : null;
    },
    act(p, t, fx) {
      const a = p.atk;
      const d = a.d;
      const press = p.input.b && !d.prevB; // ひっさつボタンを、もう一度押した
      d.prevB = p.input.b ? 1 : 0;
      if (t === 1) { d.prevB = 1; return; } // 技を出したときのボタンは、数えない
      if (!d.dive && t > 10 && t <= 60 && press) { d.dive = true; d.diveT = t; }
      if (d.dive && !d.landed) {
        const R = pickR(p, 'hf');
        fx.hit('d', circ(p.x, p.y - p.bh * 0.35, R * 0.8 + p.bh * 0.3), H(10, 260, 9, -70), { away: true });
        if (p.g) {
          d.landed = true; // 着地したら、大きな根っこ
          spawnRoot(fx.env.hz, p.slot, a.col, p.x, { w: 170, h: 330, life: 44, dmg: H(14, 400, 12, 80) });
          a.end = t + 20;
        } else if (t - d.diveT > 35) {
          a.end = t + 1; // 地面がないときは、あきらめる
        }
      }
    },
  },

  // ===== 桃 =====
  // 通常・地上: 真上にパンチ
  qng: melee({
    style: 'upper', total: 30, startup: 6, active: 8, r: 'h',
    shape: (p, R) => circ(p.x + p.f * R * 0.3, p.y - p.bh - R * 0.6, R * 1.1), hit: H(10, 320, 11, 85),
  }),
  // 通常・空中: 連続ヒットの回転攻撃。最後の一撃が当たると、1%回復
  qna: {
    style: 'spin', total: 60, lockJump: true,
    ctl: (p, t) => (t <= 30 ? { vx: 0, vy: 0 } : null),
    act(p, t, fx) {
      const R = pickR(p, 'hf');
      const shape = circ(p.x, p.y - p.bh / 2, Math.max(p.bw, p.bh) / 2 + R * 0.6);
      if (t > 6 && t <= 26 && (t - 7) % 4 === 0) fx.hit('m' + t, shape, JAB, { carry: { vx: 0, vy: 0 } });
      if (t >= 27 && t <= 31) fx.hit('fin', shape, withHeal(H(3, 280, 8, 50), 1), { away: true });
    },
  },
  // 必殺・地上: 前にピンクの星。当たると、1%回復
  qsg: {
    style: 'shoot', total: 50,
    act(p, t, fx) {
      if (t === 10) {
        const R = pickR(p, 'h');
        addHz(fx, p, { k: 'star', x: frontX(p, R * 0.5), y: midY(p), vx: p.f * 560, r: R * 0.55 + 10, life: 70, dmg: withHeal(H(8, 260, 9, 30), 1) });
      }
    },
  },
  // 必殺・空中: 爆発して上昇(着地するまで2回使える)
  qsa: {
    style: 'up', total: 40, lockJump: true,
    ctl: (p, t) => (t <= 6 ? { vx: 0, vy: 0 } : t <= 14 ? { vx: 0, vy: -900 } : null),
    act(p, t, fx) {
      if (inWin(t, 6, 8)) {
        const R = pickR(p, 'hf');
        fx.hit('b', circ(p.x, p.y - p.bh / 2, Math.max(p.bw, p.bh) / 2 + R + 40), H(10, 360, 11, 70), { away: true });
      }
    },
  },

  // ===== 黄緑(ガス) =====
  // 通常・地上: ガスを、ゆっくり前に飛ばす
  zng: {
    style: 'shoot', total: 40,
    act(p, t, fx) {
      if (t === 10) {
        addHz(fx, p, { k: 'gas', x: frontX(p, 30), y: midY(p), vx: p.f * 170, r: 55, life: 100, every: 12, dmg: GAS_HIT });
      }
    },
  },
  // 通常・空中: メテオ効果のあるパンチ
  zna: melee({
    style: 'shootdown', total: 32, startup: 9, active: 9, r: 'h',
    shape: (p, R) => circ(frontX(p, R * 0.3), p.y - p.bh * 0.15, R * 1.05), hit: H(10, 240, 8, -75),
  }),
  // 必殺・地上: ガスを発生させる(数秒、その場にとどまる)
  zsg: {
    style: 'charge', total: 50,
    act(p, t, fx) {
      if (t === 14) {
        addHz(fx, p, { k: 'gas', x: p.x + p.f * 90, y: p.y - 50, r: 140, life: 240, every: 20, dmg: GAS_HIT });
      }
    },
  },
  // 必殺・空中: ガスを出しながら、斜め上に上昇
  zsa: {
    style: 'dash', total: 44, lockJump: true,
    ctl: (p, t) => (t <= 5 ? { vx: 0, vy: 0 } : t <= 26 ? { vx: p.f * 600, vy: -600 } : null),
    act(p, t, fx) {
      if (t >= 8 && t <= 28 && (t - 8) % 4 === 0) {
        addHz(fx, p, { k: 'gas', x: p.x, y: p.y - p.bh * 0.4, r: 60, life: 110, every: 20, dmg: GAS_HIT });
      }
      if (t === 27) { p.vx *= 0.4; p.vy *= 0.4; }
    },
  },
});

// ===== 強攻撃(3番目に多い色。色のなかまで、技がかわる) =====
// 無彩色(白・灰・黒)=A / 暖色(赤・橙・黄)=W / 寒色(青・水・緑・紫)=C
const STRONG_GROUP = ['W', 'C', 'W', 'A', 'A', 'A', 'W', 'C', 'C', 'C', 'J', 'J', 'J']; // 色の番号 → なかま
const STRONG = {
  // 無彩色・地上: キック
  tAg: melee({
    style: 'kick', total: 40, startup: 9, active: 7, r: 'f',
    shape: (p, R) => circ(frontX(p, R * 0.6), p.y - p.bh * 0.25, R * 1.15), hit: H(12, 340, 12, 38),
  }),
  // 無彩色・空中: 回転攻撃
  tAa: melee({
    style: 'spin', total: 42, startup: 6, active: 20, r: 'hf',
    shape: (p, R) => circ(p.x, p.y - p.bh / 2, Math.max(p.bw, p.bh) / 2 + R * 0.7),
    hit: H(11, 330, 12, 50), opt: { away: true },
  }),
  // 暖色・地上: 少し進みながらパンチ
  tWg: melee({
    style: 'punch', total: 38, startup: 7, active: 8, r: 'h',
    ctl: (p, t) => (t > 5 && t <= 15 ? { vx: p.f * 300 } : null),
    shape: (p, R) => circ(frontX(p, R * 0.6), midY(p), R * 1.15), hit: H(12, 340, 12, 35),
  }),
  // 暖色・空中: 前にキック
  tWa: melee({
    style: 'kick', total: 38, startup: 7, active: 9, r: 'f',
    shape: (p, R) => circ(frontX(p, R * 0.6), p.y - p.bh * 0.35, R * 1.15), hit: H(12, 340, 12, 30),
  }),
  // 寒色・地上: サマーソルトキック(うしろに宙返りしながら、前から上を蹴りあげる)
  tCg: melee({
    style: 'flip', total: 44, lockJump: true, startup: 5, active: 10, r: 'f',
    ctl: (p, t) => (t <= 4 ? { vx: 0 } : t <= 14 ? { vx: -p.f * 120, vy: -620 } : null),
    shape: (p, R) => circ(frontX(p, R * 0.3), p.y - p.bh * 0.9, R * 1.2), hit: H(11, 330, 12, 80),
  }),
  // 寒色・空中: 上にフックのパンチ
  tCa: melee({
    style: 'upper', total: 36, startup: 6, active: 8, r: 'h',
    shape: (p, R) => circ(frontX(p, R * 0.2), p.y - p.bh * 0.95, R * 1.15), hit: H(11, 330, 12, 80),
  }),
};

// 和色(茶・桃・黄緑)の強攻撃
// 和色・地上: スライディング
STRONG.tJg = melee({
  style: 'slide', total: 36, startup: 4, active: 12, r: 'f',
  ctl: (p, t) => (t <= 3 ? { vx: 0 } : t <= 16 ? { vx: p.f * 780 } : null),
  shape: (p, R) => circ(frontX(p, R * 0.4), p.y - R * 0.6, R * 1.1), hit: H(11, 300, 10, 40),
});
// 和色・空中: 真上を蹴る
STRONG.tJa = melee({
  style: 'kickup', total: 36, startup: 6, active: 8, r: 'f',
  shape: (p, R) => circ(p.x + p.f * R * 0.1, p.y - p.bh - R * 0.7, R * 1.15), hit: H(11, 330, 12, 85),
});

// 強攻撃を始める(3番目に多い色のなかまで、技がきまる)
function startStrong(p) {
  const col = p.colSt;
  const key = 't' + (STRONG_GROUP[col] || 'A') + (p.g ? 'g' : 'a');
  p.atk = { mv: STRONG[key], t: 0, hit: [], col, key, d: {}, end: 0 };
}
// 技のアニメーション用: 今の動きの名前と、その動きの中での進みぐあい(溜めのある技は、溜めと攻撃を別々に数える)
function animOf(a) {
  const mv = a.mv;
  const t = a.t;
  if (mv.animOf) return mv.animOf(a, t);
  if (mv.segs) {
    let prev = 0;
    for (const sg of mv.segs) {
      if (t <= sg.to) return { ms: sg.style, at: t - prev, tt: sg.to - prev };
      prev = sg.to;
    }
    const last = mv.segs[mv.segs.length - 1];
    return { ms: last.style, at: last.to - (mv.segs.length > 1 ? mv.segs[mv.segs.length - 2].to : 0), tt: last.to - (mv.segs.length > 1 ? mv.segs[mv.segs.length - 2].to : 0) };
  }
  if (!mv.chargeT) return { ms: mv.style, at: t, tt: mv.total };
  if (t <= mv.chargeT) return { ms: 'charge', at: t, tt: mv.chargeT };
  return { ms: mv.style, at: t - mv.chargeT, tt: mv.total - mv.chargeT };
}

// 技を始める(special=必殺か)。始められなければ false
function startAttack(p, special) {
  const air = !p.g;
  if (special && air) {
    const max = p.colSp === 11 ? 2 : 1; // 空中必殺は、着地するまで1回だけ(桃色は2回)
    if (p.airSp >= max) return false;   // false は 0回 と同じあつかい
    p.airSp = (p.airSp || 0) + 1;
  }
  const col = special ? p.colSp : p.colNm;
  let key = COLOR_KEYS[col] + (special ? 's' : 'n') + (air ? 'a' : 'g');
  if (key === 'csg' && p.buff > 0) key = 'csg2'; // 強化中の水色の地上必殺は、上昇する突進技
  p.atk = { mv: MOVES[key], t: 0, hit: [], col, key, d: {}, end: 0 };
  return true;
}

// ---------- 場に残るもの(タネ・根っこ・ガス・星) ----------
// r.hz の中身。k: 'seed'=タネ 'root'=根っこ 'gas'=ガス 'star'=星
const HZ_KIND = { seed: 0, root: 1, gas: 2, star: 3 };

// 技から、場に残るものを出す
function addHz(fx, p, o) {
  const hz = fx.env.hz;
  hz.push(Object.assign({ t: 0, life: 60, x: 0, y: 0, vx: 0, vy: 0, r: 20, w: 0, h: 0, dx: p.f, every: 20, col: p.atk.col, owner: p.slot, hit: {}, dmg: null }, o));
  if (hz.length > 60) hz.shift();
}

// 根っこをはやす(ステージの上のときだけ)
function spawnRoot(hz, owner, col, x, root) {
  if (Math.abs(x) > STAGE.w / 2) return;
  hz.push({ k: 'root', t: 0, life: root.life || 36, x, y: STAGE.top, vx: 0, vy: 0, r: 0, w: root.w, h: root.h, dx: 1, every: 20, col, owner, hit: {}, dmg: root.dmg });
}

function stepHazards(r, alive) {
  const hz = r.hz || (r.hz = []);
  const half = STAGE.w / 2;
  r.hzT = (r.hzT || 0) + 1;
  for (let i = hz.length - 1; i >= 0; i--) {
    const z = hz[i];
    z.t++;
    z.x += z.vx * DT;
    z.y += z.vy * DT;
    const owner = alive.find((q) => q.slot === z.owner) || null;
    const att = owner || { f: z.dx };
    let dead = z.t > z.life || Math.abs(z.x) > BLAST.x + 200 || z.y > BLAST.bottom + 200 || z.y < BLAST.top - 200;
    if (!dead && (z.k === 'seed' || z.k === 'star')) {
      if (z.k === 'seed' && z.vy > 0 && Math.abs(z.x) <= half && z.y + z.r >= STAGE.top) {
        // 地面におちたタネは、根っこになる
        if (z.root) spawnRoot(hz, z.owner, z.col, z.x, z.root);
        dead = true;
      } else {
        for (const q of alive) {
          if (q.slot === z.owner || q.life !== 0 || q.inv > 0 || q.hang) continue;
          if (!circleHitsRect(z.x, z.y, z.r, hurtRect(q))) continue;
          if (!tryCounter(null, q, z.x, r.events)) {
            applyHit(att, q, z.x, z.y, z.dmg, r.events, { dirX: z.dx, col: z.col });
            if (z.k === 'seed' && z.root) spawnRoot(hz, z.owner, z.col, q.x, z.root); // 当たったところから、根っこがはえる
          }
          dead = true;
          break;
        }
      }
    } else if (!dead && z.k === 'root') {
      const grow = Math.min(1, z.t / 8); // のびていく
      const x0 = z.x - z.w / 2;
      const x1 = z.x + z.w / 2;
      const y0 = z.y - z.h * grow;
      const y1 = z.y;
      if (z.t >= 3 && z.t <= z.life - 6) {
        for (const q of alive) {
          if (q.slot === z.owner || q.life !== 0 || q.inv > 0 || q.hang || z.hit[q.slot]) continue;
          const hr = hurtRect(q);
          if (hr.x1 < x0 || hr.x0 > x1 || hr.y1 < y0 || hr.y0 > y1) continue;
          z.hit[q.slot] = 1;
          if (!tryCounter(null, q, z.x, r.events)) {
            applyHit(att, q, q.x, Math.max(y0, hr.y0), z.dmg, r.events, { dirX: q.x >= z.x ? 1 : -1, col: z.col });
          }
        }
      }
    } else if (!dead && z.k === 'gas') {
      // ガス: とどまっているあいだ、中にいる人に、少しずつダメージ(弱く、その場にとどめる)
      for (const q of alive) {
        if (q.slot === z.owner || q.life !== 0 || q.inv > 0 || q.hang) continue;
        if (!circleHitsRect(z.x, z.y, z.r, hurtRect(q))) continue;
        if (q.gasT !== undefined && r.hzT - q.gasT < z.every) continue; // ガスが重なっていても、ダメージは一定のあいだをあける
        q.gasT = r.hzT;
        applyHit(att, q, q.x, q.y - q.bh * 0.5, z.dmg, r.events, { carry: { vx: 0, vy: -40 }, col: z.col });
      }
    }
    if (dead) hz.splice(i, 1);
  }
}

// 弾(水の弾など)を動かして、当たったら吹っ飛ばす
function stepProjectiles(r, alive) {
  for (let i = r.projs.length - 1; i >= 0; i--) {
    const b = r.projs[i];
    b.x += b.vx * DT;
    b.y += b.vy * DT;
    b.life--;
    let dead = b.life <= 0 || Math.abs(b.x) > BLAST.x + 200 || b.y > BLAST.bottom + 200 || b.y < BLAST.top - 200;
    // 下向きの弾は、ステージにぶつかって消える
    if (!dead && b.vy > 0 && Math.abs(b.x) <= STAGE.w / 2 && b.y + b.r >= STAGE.top) dead = true;
    // 地面の衝撃波は、ステージのはしで消える
    if (!dead && b.ground && Math.abs(b.x) > STAGE.w / 2 + 30) dead = true;
    if (!dead) {
      for (const q of alive) {
        if (q.slot === b.owner || q.life !== 0 || q.inv > 0 || q.hang) continue;
        if (circleHitsRect(b.x, b.y, b.r, hurtRect(q))) {
          if (!tryCounter(null, q, b.x, r.events)) {
            const dirX = b.away ? (q.x >= b.x ? 1 : -1) : b.dx;
            applyHit({ f: b.dx }, q, b.x, b.y, b.hit, r.events, { dirX, col: b.col });
          }
          dead = true;
          break;
        }
      }
    }
    if (dead) r.projs.splice(i, 1);
  }
}

// ---------- 動き ----------
// 崖(ステージのかど)につかまっている間の動き
function hangUpdate(p, pL, pR, pJ) {
  const s = p.hang; // -1=左の崖 1=右の崖
  const half = STAGE.w / 2;
  p.hangT++;
  p.vx = 0;
  p.vy = 0;
  p.x = s * (half + p.bw / 2);
  p.y = STAGE.top + p.bh + 6;
  p.f = -s; // ステージのほうを向く
  if (p.hangT < 12) return; // つかまった直後は少しの間、操作できない

  const toStage = s < 0 ? pR : pL; // ステージ側へ押す
  const away = s < 0 ? pL : pR;    // 反対側へ押す
  if (pJ) {
    // 飛び上がる
    p.hang = 0;
    p.cd = 30;
    p.vy = -PHYS.jump;
    p.vx = -s * 160;
    p.g = false;
  } else if (toStage) {
    // ステージにのぼる
    p.hang = 0;
    p.x = s * (half - p.bw / 2 - 6);
    p.y = STAGE.top;
    p.vx = 0;
    p.vy = 0;
    p.g = true;
    p.airJump = false;
    p.airSp = false;
  } else if (away || p.hangT > 300) {
    // はなす(つかまりつづけると5秒で自動ではなれる)
    p.hang = 0;
    p.cd = 40;
    p.vx = s * 80;
    p.g = false;
  }
}

// 崖につかまれるか調べる
function tryGrab(p, occ) {
  if (p.g || p.vy < 0 || p.cd > 0 || p.stun > 0) return;
  const s = p.x < 0 ? -1 : 1;
  if (p.f !== -s) return; // ステージのほうを向いているときだけ
  if (occ[s] !== undefined && occ[s] !== p.slot) return; // 先に誰かがつかまっている
  const half = STAGE.w / 2;
  const dy = p.y - p.bh - STAGE.top;          // 頭が崖の上面よりどれだけ下か
  const out = s * (p.x - (s * p.bw) / 2) - half; // 体のステージ側のはしが、かどより外へどれだけ出ているか
  if (dy < -20 || dy > 100 || out < -25 || out > 50) return;
  p.hang = s;
  p.hangT = 0;
  p.airJump = false; // つかまると空中ジャンプと空中必殺が回復
  p.airSp = false;
  p.atk = null;
  p.vx = 0;
  p.vy = 0;
  occ[s] = p.slot;
}

function step(p, occ, env) {
  // ヒットストップ中は、そのまま止まる(押したボタンは、おわったあとに出る)
  if (p.freeze > 0) { p.freeze--; return; }
  const i = p.input;
  const pL = i.l && !p.prevL; // 押した瞬間
  const pR = i.r && !p.prevR;
  const pJ = i.j && !p.prevJ;
  const pA = i.a && !p.prevA;
  const pB = i.b && !p.prevB;
  const pC = i.c && !p.prevC; // 強攻撃ボタン
  p.prevL = !!i.l;
  p.prevR = !!i.r;
  p.prevJ = !!i.j;
  p.prevA = !!i.a;
  p.prevB = !!i.b;
  p.prevC = !!i.c;
  if (p.cd > 0) p.cd--;
  if (p.inv > 0) p.inv--;
  if (p.buff > 0) p.buff--;

  if (p.hang) {
    hangUpdate(p, pL, pR, pJ);
    return;
  }

  const stunned = p.stun > 0;
  if (stunned) p.stun--;

  // 技を始める(のけぞり中はできない)。必殺ボタンが優先
  if (!stunned && !p.atk) {
    if (pB) startAttack(p, true);
    else if (pC) startStrong(p);
    else if (pA) startAttack(p, false);
  }

  // 技による動きの指定(速さを直接きめる技がある)
  let ctl = null;
  if (p.atk) {
    p.atk.t++;
    if (p.atk.mv.ctl) ctl = p.atk.mv.ctl(p, p.atk.t) || null;
  }
  const lockJump = !!(p.atk && p.atk.mv.lockJump);

  // 左右移動(地上で技を出している間・のけぞり中は動けない)
  const dir = stunned || (p.atk && p.g) ? 0 : (i.r ? 1 : 0) - (i.l ? 1 : 0);
  const mob = p.buff > 0 ? 1.4 : 1; // 水色の強化中は、動きが速くなる
  const maxRun = PHYS.run * p.speedMul * mob;
  if (ctl && ctl.vx !== undefined) {
    p.vx = ctl.vx;
  } else if (dir) {
    if (!p.atk) p.f = dir;
    const acc = (p.g ? PHYS.groundAcc : PHYS.airAcc) * mob;
    const target = dir * maxRun;
    if (p.vx < target) p.vx = Math.min(target, p.vx + acc * DT);
    else p.vx = Math.max(target, p.vx - acc * DT);
  } else {
    const fr = p.g ? PHYS.groundFric : stunned ? 220 : PHYS.airFric;
    if (p.vx > 0) p.vx = Math.max(0, p.vx - fr * DT);
    else p.vx = Math.min(0, p.vx + fr * DT);
  }

  // ジャンプ(押した瞬間だけ)
  if (!stunned && pJ && !lockJump) {
    if (p.g) {
      p.vy = -PHYS.jump;
      p.g = false;
    } else if (!p.airJump) {
      p.vy = -PHYS.airJump;
      p.airJump = true;
    }
  }

  // 移動
  const prevY = p.y;
  if (ctl && ctl.vy !== undefined) {
    p.vy = ctl.vy;
    if (ctl.vy < 0) p.g = false;
  } else if (!p.g) {
    p.vy = Math.min(PHYS.maxFall, p.vy + PHYS.gravity * p.gravMul * DT);
  }
  p.x += p.vx * DT;
  p.y += p.vy * DT;

  // ステージ
  const half = STAGE.w / 2;
  const edge = half + p.bw / 4;
  if (!p.g && p.vy >= 0 && prevY <= STAGE.top + 1 && p.y >= STAGE.top && Math.abs(p.x) <= edge) {
    p.y = STAGE.top;
    p.vy = 0;
    p.g = true;
    p.airJump = false; // 着地で回復
    p.airSp = false;
  } else if (p.g && Math.abs(p.x) > edge) {
    p.g = false;
  }
  // ステージの側面(壁)
  if (!p.g && p.y > STAGE.top + 24 && p.y < STAGE.top + STAGE.wall + p.bh && Math.abs(p.x) < half + p.bw / 2) {
    p.x = p.x < 0 ? -half - p.bw / 2 : half + p.bw / 2;
    p.vx = 0;
  }

  if (!stunned) tryGrab(p, occ); // 崖つかまり

  // 技の当たり判定・弾
  if (p.atk) {
    p.atk.mv.act(p, p.atk.t, makeFx(p, env));
    const a = p.atk;
    if (a && a.t >= (a.end || a.mv.total)) p.atk = null;
  }

  // 画面外に出たら撃墜
  if (Math.abs(p.x) > BLAST.x || p.y > BLAST.bottom || p.y < BLAST.top) p.ko = true;
}

// ---------- コンピューター(テスト用) ----------
// 色の番号 → RGB(絵をつくるときに使う)
const PAL_RGB = [[229, 50, 45], [37, 99, 232], [245, 197, 24], [255, 255, 255], [21, 21, 21], [141, 147, 156], [242, 138, 29], [79, 195, 247], [61, 166, 74], [142, 68, 200], [139, 90, 43], [255, 143, 183], [164, 211, 42]];

// PNG の絵をつくる(画像のライブラリを使わずに、自分でつくる)
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // フィルターなし
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8ビット
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// コンピューターのキャラの絵: 3つの色を、上・中・下にぬった、まるいキャラ
function makeBotPng(w, h, cols) {
  const px = Buffer.alloc(w * h * 4);
  const cx = w / 2;
  const cy = h * 0.55;
  const rx = w * 0.45;
  const ry = h * 0.43;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2;
      if (d > 1) continue;
      const i = (y * w + x) * 4;
      const v = (y + 0.5 - (cy - ry)) / (2 * ry); // 0(上)〜1(下)
      let rgb = PAL_RGB[v < 0.5 ? cols[0] : v < 0.8 ? cols[1] : cols[2]];
      if (d > 0.82) rgb = [21, 21, 21]; // ふちどり
      // 目
      const ey = cy - ry * 0.35;
      for (const ex of [cx - rx * 0.35, cx + rx * 0.35]) {
        const e = Math.hypot(x + 0.5 - ex, y + 0.5 - ey);
        if (e < Math.max(3, w * 0.07)) rgb = e < Math.max(1.6, w * 0.035) ? [21, 21, 21] : [255, 255, 255];
      }
      px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2]; px[i + 3] = 255;
    }
  }
  return 'data:image/png;base64,' + makePng(w, h, px).toString('base64');
}

// コンピューターの技の色を、ランダムにきめなおす(試合がはじまるたび)
function rerollBot(r) {
  const bot = [...r.players.values()].find((q) => q.bot);
  if (!bot) return;
    // 保存したキャラが、とどいているとき: そのキャラ(絵も、色も、手足も)を、そのまま使う
  const sv = r.botArt;
  r.botArt = null;
  if (sv) {
    bot.colors = [];
    for (let k = 0; k < NCOLORS; k++) bot.colors.push(clampInt(sv.c[k], 65536));
    bot.rig = sv.rig;
    bot.bw = sv.rig.w * SCALE;
    bot.bh = sv.rig.h * SCALE;
    bot.hb = sv.rig.hb.map((v) => v * SCALE);
    bot.limbs = sv.rig.parts.map((p) => ({ k: p.k, a: p.a }));
    bot.area = sv.area;
    applyBody(bot);
    bot.active = true;
    broadcast(r, artMsg(bot));
    return;
  }
  // 1番目・2番目・3番目の色を、ランダムにえらぶ(かたよらないように、トランプのようにまぜる)
  const pool = [...Array(NCOLORS).keys()];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const idx = pool.slice(0, 3);
  const cnt = [3000, 1800, 1000].map((v) => Math.round(v * (0.8 + Math.random() * 0.4)));
  const big = 1.5 + Math.random() * 0.5; // 大きさは、1.5〜2倍
  const w = Math.round((56 + Math.floor(Math.random() * 36)) * big);
  const h = Math.round((70 + Math.floor(Math.random() * 30)) * big);
  bot.colors = new Array(NCOLORS).fill(0);
  idx.forEach((c, k) => { bot.colors[c] = cnt[k]; });
  bot.rig = { w, h, body: makeBotPng(w, h, idx), hb: [4, 4, w - 8, h - 8], parts: [] };
  bot.bw = w * SCALE;
  bot.bh = h * SCALE;
  bot.hb = bot.rig.hb.map((v) => v * SCALE);
  bot.limbs = [];
  bot.area = Math.round(w * h * 0.55);
  applyBody(bot);
  bot.active = true;
  broadcast(r, artMsg(bot));
}

function addBot(r) {
  let slot = 0;
  while (r.players.has(slot)) slot++;
  const bot = makePlayer(slot);
  bot.bot = true;
  bot.ai = { cool: 40, t: 0 };
  r.players.set(slot, bot);
  rerollBot(r);
  spawn(bot, false);
}

// コンピューターの動き(ボタンをおす代わりに、p.input をきめる)
function botThink(p, alive) {
  const ai = p.ai;
  const inp = { l: 0, r: 0, j: 0, a: 0, b: 0, c: 0 };
  p.input = inp;
  ai.t++;
  ai.cool = Math.max(0, ai.cool - 1);
  if (p.life !== 0 || p.stun > 0) return;
  const half = STAGE.w / 2;
  // 崖につかまっているとき: 少し待って、ステージにのぼる
  if (p.hang) {
    if (p.hangT > 25) { if (p.hang < 0) inp.r = 1; else inp.l = 1; }
    return;
  }
  // ステージのそと・下にいるとき: もどる
  if (!p.g && (Math.abs(p.x) > half - 20 || p.y > 40)) {
    if (p.x > 0) inp.l = 1; else inp.r = 1;
    if (p.vy > 0 && !p.airJump && ai.t % 6 === 0) inp.j = 1;
    if (p.y > 150 && !p.airSp && ai.t % 9 === 0) inp.b = 1;
    return;
  }
  const tgt = alive.filter((q) => q !== p && q.life === 0).sort((a, b) => Math.abs(a.x - p.x) - Math.abs(b.x - p.x))[0];
  if (!tgt) return;
  const dx = tgt.x - p.x;
  const dy = tgt.y - p.y;
  const dist = Math.abs(dx);
  const dir = dx > 0 ? 1 : -1;
  const edgeOk = (d) => Math.abs(p.x + d * 60) < half - 40; // ステージのはしからは、落ちない
  if (!p.atk) {
    if (dist > 110) { if (edgeOk(dir)) { if (dir > 0) inp.r = 1; else inp.l = 1; } }
    else if (p.f !== dir) { if (dir > 0) inp.r = 1; else inp.l = 1; } // 相手のほうをむく
    else if (dist < 45 && Math.random() < 0.06 && edgeOk(-dir)) { if (dir > 0) inp.l = 1; else inp.r = 1; } // たまに、少しさがる
    if ((dy < -90 && Math.random() < 0.04) || Math.random() < 0.004) inp.j = 1; // 相手が上にいるとき・たまに、ジャンプ
  }
  // こうげき(通常・強・必殺を、ランダムに)
  if (!p.atk && ai.cool === 0 && p.f === dir) {
    if (dist < 150 && Math.abs(dy) < 140 && Math.random() < 0.07) {
      const rr = Math.random();
      if (rr < 0.45) inp.a = 1; else if (rr < 0.75) inp.c = 1; else inp.b = 1;
      ai.cool = 25 + Math.floor(Math.random() * 40);
    } else if (dist >= 150 && dist < 450 && Math.random() < 0.015) {
      inp.b = 1; // 遠くから、必殺
      ai.cool = 60;
    }
  }
}

// ---------- 部屋 ----------
const rooms = new Map();

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(r, obj) {
  const s = JSON.stringify(obj);
  for (const p of r.players.values()) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(s);
  }
}

function rosterMsg(r) {
  return {
    t: 'roster',
    phase: r.phase,
    p: [...r.players.values()].map((p) => ({ s: p.slot, r: p.active ? 1 : 0, v: p.vote ? 1 : 0 })),
  };
}

function allReady(r) {
  if (r.players.size === 0) return false;
  for (const p of r.players.values()) if (!p.active) return false;
  return true;
}

function startMatch(r) {
  if (r.cpu) rerollBot(r); // コンピューターの技の色を、ランダムにきめなおす
  r.phase = 'play';
  r.versus = r.players.size >= 2;
  r.events = [];
  r.projs = [];
  r.tick = 0;
  for (const p of r.players.values()) {
    resetFighter(p);
    spawn(p, false);
  }
  broadcast(r, rosterMsg(r));
}

// 試合終了。winner は勝った人の番号(ひきわけは -1)
function endMatch(r, winner) {
  r.phase = 'result';
  for (const p of r.players.values()) p.vote = !!p.bot; // コンピューターは、すぐに「もういちど」にしておく
  broadcast(r, { t: 'result', w: winner });
  broadcast(r, rosterMsg(r));
}

// 全員が「もういちど」を押したら、同じキャラでもう一度
function checkRematch(r) {
  if (r.phase !== 'result') return;
  const act = [...r.players.values()].filter((p) => p.active);
  if (act.length === 0 || !act.every((p) => p.vote)) return;
  if (r.cpu) rerollBot(r); // コンピューターの技の色を、ランダムにきめなおす
  r.versus = act.length >= 2;
  r.events = [];
  r.projs = [];
  r.tick = 0;
  for (const p of act) {
    resetFighter(p);
    spawn(p, false);
    p.inv = 60;
  }
  r.phase = 'play';
  broadcast(r, rosterMsg(r));
}

function artMsg(p) {
  return { t: 'art', s: p.slot, rig: p.rig, w: p.bw, h: p.bh, sp: p.colSp, nm: p.colNm, st: p.colSt };
}

// 届いた絵のデータを確認して、安全な形にそろえる
function cleanRig(r) {
  if (!r || typeof r !== 'object') return null;
  const w = Math.round(+r.w);
  const h = Math.round(+r.h);
  if (!(w >= 4 && w <= 256 && h >= 4 && h <= 256)) return null;
  const okImg = (v) => typeof v === 'string' && v.startsWith('data:image/png;base64,') && v.length <= 200000;
  if (!okImg(r.body)) return null;
  if (!Array.isArray(r.parts) || r.parts.length > 8) return null;
  const num = (v, max) => Math.max(0, Math.min(max, +v || 0));
  const parts = [];
  for (const p of r.parts) {
    if (!p || (p.k !== 'h' && p.k !== 'f') || !okImg(p.img)) return null;
    parts.push({
      k: p.k,
      i: Math.max(0, Math.min(7, Math.floor(+p.i) || 0)),
      img: p.img,
      x: num(p.x, 256), y: num(p.y, 256), w: num(p.w, 256), h: num(p.h, 256),
      px: num(p.px, 256), py: num(p.py, 256),
      a: Math.floor(num(p.a, 65536)),
      d0: Math.max(-7, Math.min(7, +p.d0 || 0)),
    });
  }
  const hb = Array.isArray(r.hb) && r.hb.length === 4 ? r.hb.map((v) => num(v, 256)) : [0, 0, w, h];
  const rig = { w, h, body: r.body, hb, parts };
  if (JSON.stringify(rig).length > 500000) return null;
  return rig;
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/r/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/healthz', (req, res) => res.send('ok'));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 600 * 1024 });

function clampInt(v, max) {
  return Math.max(0, Math.min(max, Math.floor(+v) || 0));
}

wss.on('connection', (ws) => {
  let room = null;
  let player = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join' && !room) {
      const id = String(m.room || '').toLowerCase();
      if (!/^[a-z0-9]{3,12}$/.test(id)) return ws.close();

      let r = rooms.get(id);
      if (!r) {
        r = { id, players: new Map(), tick: 0, phase: 'draw', versus: false, events: [], projs: [], cpu: !!m.cpu };
        rooms.set(id, r);
      }
      let slot = -1;
      for (let s = 0; s < MAX_PLAYERS; s++) {
        if (!r.players.has(s)) { slot = s; break; }
      }
      if (r.cpu && [...r.players.values()].some((p) => !p.bot)) slot = -1; // テストの部屋は、1人だけ
      if (slot < 0) {
        send(ws, { t: 'full' });
        return ws.close();
      }
      room = r;
      player = makePlayer(slot);
      player.ws = ws;
      r.players.set(slot, player);

      send(ws, { t: 'welcome', you: slot, room: id, stage: STAGE, phase: r.phase });
      for (const q of r.players.values()) {
        if (q.active && q.rig) send(ws, artMsg(q));
      }
      if (r.cpu) addBot(r); // テストの部屋には、コンピューターを入れる
      broadcast(r, rosterMsg(r));

    } else if (!player) {
      return;

    } else if (m.t === 'input') {
      player.input = { l: m.l ? 1 : 0, r: m.r ? 1 : 0, j: m.j ? 1 : 0, a: m.a ? 1 : 0, b: m.b ? 1 : 0, c: m.c ? 1 : 0 };

    } else if (m.t === 'art') {
      // 描いた絵を受け取る
      const rig = cleanRig(m.rig);
      if (!rig) return;
      if (room.phase !== 'draw' && player.active) return;

      player.rig = rig;
      player.bw = rig.w * SCALE;
      player.bh = rig.h * SCALE;
      player.hb = rig.hb.map((v) => v * SCALE);
      player.limbs = rig.parts.map((p) => ({ k: p.k, a: p.a }));
      player.area = clampInt(m.area, 65536);
      player.colors = [];
      for (let k = 0; k < NCOLORS; k++) player.colors.push(Array.isArray(m.c) ? clampInt(m.c[k], 65536) : 0);
      applyBody(player);
      resetFighter(player);
      player.active = true;
      spawn(player, false);

      broadcast(room, artMsg(player));
      if (room.phase === 'draw' && room.players.size === MAX_PLAYERS && allReady(room)) {
        startMatch(room);
      } else {
        broadcast(room, rosterMsg(room));
      }

    } else if (m.t === 'botart') {
      // テストの部屋: つぎの試合で、コンピューターが使うキャラ(保存したキャラからランダム)。なければ、おまかせの色
      if (room.cpu) {
        const rig = m.rig ? cleanRig(m.rig) : null;
        room.botArt = rig ? { rig, area: clampInt(m.area, 65536), c: Array.isArray(m.c) ? m.c : [] } : null;
      }
      
    } else if (m.t === 'redraw') {
      // 試合が始まる前なら、描き直せる
      if (room.phase === 'draw' && player.active) {
        player.active = false;
        player.rig = null;
        broadcast(room, rosterMsg(room));
      }

    } else if (m.t === 'start') {
      // 全員かけたら「はじめる」で試合開始
      if (room.phase === 'draw' && allReady(room)) startMatch(room);

    } else if (m.t === 'rematch') {
      // 試合のあと「もういちど」
      if (room.phase === 'result' && player.active) {
        player.vote = true;
        checkRematch(room);
        if (room.phase === 'result') broadcast(room, rosterMsg(room));
      }
    }
  });

  ws.on('close', () => {
    if (room && player) {
      room.players.delete(player.slot);
      if ([...room.players.values()].every((q) => q.bot)) {
        rooms.delete(room.id);
      } else {
        checkRematch(room);
        broadcast(room, rosterMsg(room));
      }
    }
  });
});

// 接続が切れないように、定期的に声をかける
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.ping();
  }
}, 25000);

// ---------- メインループ ----------
setInterval(() => {
  for (const r of rooms.values()) {
    if (r.phase !== 'play') continue;
    r.tick++;

    const present = [...r.players.values()].filter((p) => p.active);
    if (present.length >= 2) r.versus = true;

    // 復活
    for (const p of present) {
      if (p.life === 1 && --p.respT <= 0) respawn(p);
    }

    // 戦っている人を動かす
    const alive = present.filter((p) => p.life === 0);
    const occ = {}; // 崖ごとに、つかまっている人
    for (const p of alive) if (p.hang) occ[p.hang] = p.slot;
    const env = { others: alive, events: r.events, projs: r.projs, hz: (r.hz = r.hz || []), occ };
    for (const p of alive) if (p.bot) botThink(p, alive);
    for (const p of alive) step(p, occ, env);
    stepProjectiles(r, alive);
    stepHazards(r, alive);
    for (const p of alive) if (p.ko) koPlayer(r, p, r.events);

    // 勝敗(対戦のとき、残機が残っている人が1人以下になったら終わり)
    let ended = false;
    if (r.versus) {
      const holders = present.filter((p) => p.stocks > 0);
      if (holders.length <= 1) {
        endMatch(r, holders.length ? holders[0].slot : -1);
        ended = true;
      }
    }

    if (r.tick % SEND_EVERY === 0 || ended) {
      const msg = {
        t: 'state',
        p: present.map((p) => ({
          s: p.slot,
          x: +p.x.toFixed(1),
          y: +p.y.toFixed(1),
          f: p.f,
          g: p.g ? 1 : 0,
          h: p.hang ? 1 : 0,
          vx: Math.round(p.vx),
          vy: Math.round(p.vy),
          d: p.dmg,
          st: p.stocks,
          l: p.life,
          iv: p.inv > 0 ? 1 : 0,
          hs: p.stun > 0 ? 1 : 0,
          at: p.atk ? animOf(p.atk).at : 0,
          tt: p.atk ? animOf(p.atk).tt : 0,
          ms: p.atk ? animOf(p.atk).ms : '',
          ch: p.atk && p.atk.mv.chargeT && p.atk.t <= p.atk.mv.chargeT ? Math.round((100 * p.atk.t) / p.atk.mv.chargeT) : 0,
          bf: p.buff > 0 ? Math.max(1, Math.round((100 * p.buff) / BUFF_FRAMES)) : 0,
          fx: p.fxAcc,
        })),
        pj: r.projs.map((b) => [Math.round(b.x), Math.round(b.y), Math.round(b.r), b.col, Math.round(b.vx), Math.round(b.vy), b.shape || 0]),
        hz: r.hz.map((z) => [HZ_KIND[z.k], Math.round(z.x), Math.round(z.y), Math.round(z.k === 'root' ? z.w : z.r), Math.round(z.k === 'root' ? z.h : 0), z.t, z.life, Math.round(z.vx), Math.round(z.vy), z.col]),
      };
      for (const p of present) p.fxAcc = [];
      if (r.events.length) {
        msg.ev = r.events;
        r.events = [];
      }
      broadcast(r, msg);
    }
  }
}, 1000 / TICK);

server.listen(PORT, () => console.log('listening on ' + PORT));
