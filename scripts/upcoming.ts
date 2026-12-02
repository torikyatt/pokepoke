// 先行公開の情報から作るカード（data/upcoming.yaml・data/upcoming-*.yaml）を data/cards.json に足す。npm run data の match-ja のあと・translate の前に動かす。
// 元データに実装予定日以降のプリントが出たら（＝実装されて本物のデータが入ったら）、そのパックのカードは足さない
// 実装日を過ぎても元データにまだ入っていないものは、先行公開の情報のまま「実装済み」として足す（デッキにも入れられる）
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";
import type { Attack, Card, CardKind, EnergyType, Upcoming } from "./lib/types.ts";

const DATA = join(import.meta.dirname, "../data");
const COST: Record<string, EnergyType> = {
  G: "grass", R: "fire", W: "water", L: "lightning", P: "psychic",
  F: "fighting", D: "darkness", M: "metal", N: "dragon", C: "colorless",
};

interface YEffect { nameJa?: string; nameEn?: string; textJa?: string; textEn?: string; unknown?: boolean; tentative?: boolean; machine?: boolean }
interface YAttack extends YEffect { cost: string; damage?: number | string }
// pack: 弾の中のパック（日本語。どのパックからも出るなら無し）。how: パック以外の入手方法
interface YPrint { id: string; set?: string; rarity: string; image?: string; imageEn?: string; pack?: string; how?: string }
interface YCard {
  id: string; set: string; rarity: string; image?: string; imageEn?: string; pack?: string; how?: string; source?: string;
  nameEn: string; nameJa?: string; // 日本語名が無ければ translate.ts が埋める
  kind?: CardKind; // 無ければポケモン
  type?: EnergyType[]; stage?: Card["stage"]; evolvesFrom?: string; rule?: Card["rule"];
  hp?: number; weakness?: EnergyType; retreat?: number; unknown?: Upcoming["unknown"]; machine?: boolean;
  ability?: YEffect; attacks?: YAttack[];
  text?: YEffect; // トレーナーズの効果
  prints?: YPrint[]; // 絵違い（☆・色違いなど）
}
// date: 実装日（元データにこの日以降のプリントが出たら外す）。available: 配布が始まる日（プロモ・スペシャルパック。外すのは同じカードが元データに出たとき）
// 既存カードの再録（新しいパックの絵違い）。of: 既存カードのID
interface YReprint extends YPrint { of: string; set: string }
interface YSet { code: string; nameEn: string; nameJa: string; date?: string; available?: string; source: string }
// 手で書いたもの（upcoming.yaml）と、先行公開の全カード一覧から作ったもの（upcoming-*.yaml）
const files = ["upcoming.yaml", ...readdirSync(DATA).filter((f) => /^upcoming-.+\.yaml$/.test(f)).sort()];
const y = { sets: [] as YSet[], cards: [] as YCard[], reprints: [] as YReprint[] };
for (const f of files) {
  const d = loadYaml(readFileSync(join(DATA, f), "utf8")) as { sets?: YSet[]; cards?: YCard[]; reprints?: YReprint[] };
  y.sets.push(...(d.sets ?? []));
  y.cards.push(...(d.cards ?? []));
  y.reprints.push(...(d.reprints ?? []));
}

const cards: Card[] = JSON.parse(readFileSync(join(DATA, "cards.json"), "utf8")).filter((c: Card) => !c.upcoming);
for (const c of cards) c.prints = c.prints.filter((p) => !p.prelim); // 前に足した再録は足し直す
// 今日（日本時間）。実装日・配布開始日を過ぎたものは実装済み
const today = process.env.TODAY ?? new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const released = (c: Card) => c.prints.filter((p) => !p.prelim).map((p) => p.released ?? "").filter(Boolean);
// 実装済みになったか: パックは「予定日以降のプリントが元データにある」。
// 日付の無いもの（プロモ・スペシャルパック）は「名前・HP・ワザのコストとダメージが同じカードが元データにある」
// （フシギダネのように同じ名前の別のカードが前からあるので、名前だけでは決めない）
const atkKey = (cost: string, damage: number | string | undefined, name?: string) => `${name ?? "?"}:${[...cost].sort().join("")}:${String(damage ?? "").replace(/[+×]/, "")}`;
const CODE: Record<string, string> = Object.fromEntries(Object.entries(COST).map(([k, v]) => [v, k]));
// ワザ名が分かっていないもの（?）は、名前を比べない
const realKey = (c: Card, x: YCard) =>
  c.attacks.map((a, i) => atkKey(Object.entries(a.cost).flatMap(([t, n]) => Array(n).fill(CODE[t])).join(""), a.damage, x.attacks?.[i]?.nameEn ? a.nameEn : undefined)).join("|");
// 同じ収録ID（「pc-009」）のプリントが元データにあれば、それも実装済み
const realIds = new Set(cards.flatMap((c) => c.prints.filter((p) => !p.prelim).map((p) => p.id)));
const arrived = (date: string | undefined, x: YCard) =>
  realIds.has(x.id) ||
  (date
    ? cards.some((c) => released(c).some((d) => d >= date))
    : cards.some((c) => c.nameEn === x.nameEn && c.hp === x.hp && realKey(c, x) === (x.attacks ?? []).map((a) => atkKey(a.cost, a.damage, a.nameEn)).join("|") && (x.kind ?? "pokemon") === c.kind && (c.kind === "pokemon" || c.text?.textEn === x.text?.textEn)));

const effect = (e: YEffect, machine: boolean) => ({
  ...(e.unknown ? { unknown: true as const } : {}),
  ...(e.tentative ? { tentative: true as const } : {}),
  ...(e.nameEn ? { nameEn: e.nameEn } : {}),
  ...(e.nameJa ? { nameJa: e.nameJa } : {}),
  textEn: e.textEn ?? "",
  ...(e.textJa ? { textJa: e.textJa } : {}),
  // 日本語がそろっているときだけ出どころを決める（足りなければ translate.ts が公式訳・仮訳で埋めて決める）
  ...(e.unknown || !((e.nameJa || !e.nameEn) && (e.textJa || !e.textEn)) ? {} : { jaSource: machine ? ("machine" as const) : ("official" as const) }),
  tags: [],
});
function attack(a: YAttack, machine: boolean): Attack {
  const cost: Attack["cost"] = {};
  for (const ch of a.cost) cost[COST[ch]] = (cost[COST[ch]] ?? 0) + 1;
  const costTotal = a.cost.length;
  const dmg = a.damage === undefined ? undefined : String(a.damage);
  return {
    ...effect(a, machine || !!a.machine),
    cost, costTotal, costTyped: costTotal - (cost.colorless ?? 0),
    ...(dmg ? { damage: Number(dmg.replace(/[+×]/, "")) } : {}),
    damageVariable: !!dmg && /[+×]/.test(dmg),
  };
}

// 既存カードの再録: 元データにその収録が出たら（パックが実装されて本物のデータが入ったら）足さない
const realPrints = new Set(cards.flatMap((c) => c.prints.map((p) => p.id)));
let reprinted = 0;
for (const r of y.reprints) {
  const set = y.sets.find((s) => s.code === r.set);
  const card = cards.find((c) => c.id === r.of);
  if (realPrints.has(r.id) || (set?.date && cards.some((c) => released(c).some((d) => d >= set.date!)))) continue;
  if (!card) throw new Error(`再録の元のカードが無い: ${r.id} → ${r.of}`);
  const start = set?.date ?? set?.available;
  card.prints.push({
    id: r.id, set: r.set, setName: set?.nameEn ?? r.set, rarity: r.rarity, image: r.image ?? "", ...(start ? { released: start } : {}),
    ...(r.pack ? { pack: r.pack } : {}), ...(r.how ? { how: r.how } : {}), prelim: true,
  });
  reprinted++;
}

const added: Card[] = [];
const skipped: string[] = [];
for (const x of y.cards) {
  const set = y.sets.find((s) => s.code === x.set);
  if (arrived(set?.date, x)) {
    skipped.push(x.nameEn);
    // 実装されたカードの絵違いのうち、まだ元データに無いもの（別の先行公開のパックの絵柄）は、元データのカードに足す
    const real = cards.find((c) => c.prints.some((p) => p.id === x.id && !p.prelim));
    for (const p of x.prints ?? []) {
      if (!real || realIds.has(p.id)) continue;
      const ps = y.sets.find((s) => s.code === p.set);
      const start = ps?.date ?? ps?.available;
      real.prints.push({
        id: p.id, set: p.set ?? x.set, setName: ps?.nameEn ?? p.set ?? x.set, rarity: p.rarity, image: p.image ?? "", ...(start ? { released: start } : {}),
        ...(p.pack ? { pack: p.pack } : {}), ...(p.how ? { how: p.how } : {}), prelim: true,
      });
      reprinted++;
    }
    continue;
  }
  const start = set?.date ?? set?.available;
  const upcoming: Upcoming = {
    ...(start ? { date: start } : {}), source: x.source ?? set!.source, ...(x.unknown ? { unknown: x.unknown } : {}),
    ...(start && start <= today ? { released: true as const } : {}),
  };
  const setName = (code: string) => y.sets.find((s) => s.code === code)?.nameEn ?? cards.flatMap((c) => c.prints).find((p) => p.set === code)?.setName ?? code;
  const print = (p: YPrint) => {
    const ps = y.sets.find((s) => s.code === (p.set ?? x.set));
    const start = ps?.date ?? ps?.available;
    return { id: p.id, set: p.set ?? x.set, setName: setName(p.set ?? x.set), rarity: p.rarity, image: p.image ?? "", ...(p.imageEn ? { imageEn: p.imageEn } : {}), ...(start ? { released: start } : {}), ...(p.pack ? { pack: p.pack } : {}), ...(p.how ? { how: p.how } : {}) };
  };
  const kind = x.kind ?? "pokemon";
  const rule = x.rule ?? "normal";
  const card: Card = {
    id: x.id, nameEn: x.nameEn, ...(x.nameJa ? { nameJa: x.nameJa } : {}), kind,
    evolvesFrom: [], evolvesTo: [], rule, groups: /^Team Rocket's /.test(x.nameEn) ? ["team_rocket"] : [],
    attacks: (x.attacks ?? []).map((a) => attack(a, !!x.machine)),
    prints: [print({ id: x.id, rarity: x.rarity, image: x.image, imageEn: x.imageEn, pack: x.pack, how: x.how }), ...(x.prints ?? []).map(print)],
    tags: [],
    upcoming,
  };
  if (kind === "pokemon") {
    Object.assign(card, {
      type: x.type![0], ...(x.type![1] ? { type2: x.type![1] } : {}),
      stage: x.stage, ...(x.evolvesFrom ? { evolvesFromName: x.evolvesFrom } : {}),
      points: rule === "mega_ex" ? 3 : rule === "ex" ? 2 : 1,
      hp: x.hp, ...(x.weakness ? { weakness: x.weakness } : {}), ...(x.retreat !== undefined ? { retreat: x.retreat } : {}),
      ...(x.ability ? { ability: effect(x.ability, !!x.machine) } : {}),
    });
  } else card.text = effect(x.text ?? { textEn: "" }, !!x.machine);
  added.push(card);
}

// 進化のつながり（名前で結ぶ。既存のカードの進化先にも足す）
const nameKey = (n: string) => n.replace(/\s+/g, "").toLowerCase();
const all = [...cards, ...added];
for (const c of added) {
  for (const p of all) {
    if (c.evolvesFromName && nameKey(p.nameEn) === nameKey(c.evolvesFromName)) {
      c.evolvesFrom.push(p.id);
      p.evolvesTo.push(c.id);
    }
    if (p.evolvesFromName && nameKey(p.evolvesFromName) === nameKey(c.nameEn)) {
      p.evolvesFrom.push(c.id);
      c.evolvesTo.push(p.id);
    }
  }
}

// 特性で別のポケモンとして進化できるもの（イーブイex「ブイブイしんか」: イーブイから進化するポケモンに進化できる）
for (const c of all) {
  const m = c.ability?.textEn?.match(/can evolve into any Pokémon that evolves from ([A-Z][\w'.-]*(?: [A-Z][\w'.-]*)*)/);
  if (!m) continue;
  for (const p of all) {
    if (!p.evolvesFromName || nameKey(p.evolvesFromName) !== nameKey(m[1])) continue;
    c.evolvesTo.push(p.id);
    p.evolvesFrom.push(c.id);
  }
}

// 実装前のカードどうしは両方から結ぶので、重なりを除く
for (const c of all) {
  c.evolvesFrom = [...new Set(c.evolvesFrom)];
  c.evolvesTo = [...new Set(c.evolvesTo)];
}

writeFileSync(join(DATA, "cards.json"), JSON.stringify(all, null, 1));
const out = added.filter((c) => c.upcoming!.released).length;
console.log(`先行公開のカード ${added.length} 枚を追加（うち実装済み ${out} 枚）・既存カードの再録 ${reprinted} 枚${skipped.length ? ` / 実装済みなので外した ${skipped.length} 枚: ${skipped.join(", ")}` : ""}`);
