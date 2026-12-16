// Serebii のカード一覧（parse.py の出力）から data/upcoming-serebii.yaml を作る。元データ（PocketDecks）に新しいパックが入るまでのつなぎ
//   ・data/cards.json と同じカード（名前・HP・ワザ・特性）は既存カードの再録、同じパックの同じカードは絵違いにまとめる
//   ・先行公開のときに手で書いたカード（HAND。ふつうは git show HEAD:data/upcoming.yaml）の公式の日本語を引き継ぐ
// 使い方（リポジトリの直下で）:
//   SET=c2 SLUG=legendofthesilverocean BASE=88 NAME_EN="Legend of the Silver Ocean" NAME_JA=銀海の伝説 DATE=2026-12-16 \
//   HAND=hand.yaml STAGE='{"Dreepy":["basic",null]}' NAMEJA='{"Canari":"カナリィ"}' node scripts/serebii/gen.mjs cards.json
//   STAGE: 既存カードに無いポケモンの進化（[段階, 進化元]）。NAMEJA: 分かっている公式のカード名
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(process.cwd() + "/package.json");
const yaml = require("js-yaml");

// Serebii の誤記・表記ゆれを、既存カードの公式の書き方に合わせる
const FIX = [
  [/\batacks\b/g, "attacks"], [/\bLighting Energy\b/g, "Lightning Energy"], [/\bia attached\b/g, "is attached"],
  [/from-and effects of-attacks/g, "from—and effects of—attacks"], [/ take -(\d+) damage/g, " take −$1 damage"], [/ takes -(\d+) damage/g, " takes −$1 damage"],
  [/attacks and abilities\./g, "attacks and Abilities."],
  // 元データは「[W] Energy」「Benched [L] Pokémon」の書き方
  [/\b(Grass|Fire|Water|Lightning|Psychic|Fighting|Darkness|Metal|Dragon)( Energy| Pokémon)/g, (_, t, w) => `[${{ Grass: "G", Fire: "R", Water: "W", Lightning: "L", Psychic: "P", Fighting: "F", Darkness: "D", Metal: "M", Dragon: "N" }[t]}]${w}`],
];
const fix = (t) => FIX.reduce((t, [a, b]) => t.replace(a, b), t);
const src = JSON.parse(readFileSync(process.argv[2], "utf8"), (k, v) => (typeof v === "string" && (k === "text" || k === "texts") ? fix(v) : Array.isArray(v) && k === "texts" ? v.map(fix) : v));
const cards = JSON.parse(readFileSync("data/cards.json", "utf8")).filter((c) => !c.upcoming);
const hand = yaml.load(readFileSync(process.env.HAND ?? "data/upcoming.yaml", "utf8")).cards;
const T = { G: "grass", R: "fire", W: "water", L: "lightning", P: "psychic", F: "fighting", D: "darkness", M: "metal", N: "dragon", C: "colorless" };
const CODE = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, k]));
const SET = process.env.SET ?? "c2";
const URL = `https://www.serebii.net/tcgpocket/${process.env.SLUG ?? "legendofthesilverocean"}/`;
const BASE = Number(process.env.BASE ?? 88);

// 手で直すところ（Serebii の誤記・ページに無い情報）
const TRAINER = JSON.parse(process.env.TRAINER ?? "{}"); // name -> kind
const STAGE = JSON.parse(process.env.STAGE ?? "{}"); // name -> [stage, evolvesFrom]
const NAMEJA = JSON.parse(process.env.NAMEJA ?? "{}"); // 公式の日本語名（分かっているもの）

const sortCost = (s) => [...s].sort().join("");
const num = (d) => (d === undefined || d === "" ? "" : String(parseInt(d)));
// 名前・HP・ワザ（名前・コスト・ダメージ）・特性名。トレーナーズは名前だけ
const sig = (x) => (x.hp ? JSON.stringify([x.name, x.hp, (x.attacks ?? []).map((a) => [a.name, sortCost(a.cost), num(a.damage)]), x.ability?.name ?? null]) : JSON.stringify([x.name]));
const realSig = (c) =>
  c.kind === "pokemon"
    ? JSON.stringify([c.nameEn, c.hp, c.attacks.map((a) => [a.nameEn, sortCost(Object.entries(a.cost).flatMap(([t, n]) => Array(n).fill(CODE[t])).join("")), num(a.damage)]), c.ability?.nameEn ?? null])
    : JSON.stringify([c.nameEn]);
// 既存カード: 名前 → 進化の段階
const stageOf = (name) => {
  if (STAGE[name]) return STAGE[name];
  const base = name.replace(/^Mega /, "").replace(/ ex$/, "");
  for (const n of [name, base]) {
    const c = cards.find((c) => c.nameEn === n && c.kind === "pokemon");
    if (c) return [c.stage, c.evolvesFromName ?? cards.find((p) => c.evolvesFrom?.includes(p.id))?.nameEn];
  }
  return undefined;
};

// ポケモン名の日本語（scripts/names-ja.ts と同じ: PokeAPI の種名に ex・メガ・リージョンを付ける）
const en2id = new Map(), id2ja = new Map();
for (const line of readFileSync("data/raw/pokeapi.species_names.csv", "utf8").split("\n").slice(1)) {
  const [id, lang, name] = line.split(",");
  if (!name) continue;
  if (lang === "9") en2id.set(name, id);
  if (lang === "11" || (lang === "1" && !id2ja.has(id))) id2ja.set(id, name);
}
const REGION = { Alolan: "アローラ", Galarian: "ガラル", Hisuian: "ヒスイ", Paldean: "パルデア" };
const pokeJa = (n) => {
  const m = n.match(/^(Mega )?(?:(Alolan|Galarian|Hisuian|Paldean) )?(.+?)( ex)?$/);
  const b = id2ja.get(en2id.get(m[3]));
  return b && `${m[1] ? "メガ" : ""}${m[2] ? REGION[m[2]] : ""}${b}${m[4] ? "ex" : ""}`;
};
const handOf = (name) => hand.find((h) => h.nameEn === name);
const out = { cards: [], reprints: [] };
const base = new Map(); // sig -> card
const problems = [];
for (const x of src) {
  const id = `${SET}-${String(x.num).padStart(3, "0")}`;
  const image = `${URL}${x.num}.jpg`;
  const s = sig(x);
  // 既存カードの再録
  const real = cards.find((c) => realSig(c) === s);
  if (x.num > BASE && base.has(s)) {
    const b = base.get(s);
    (b.prints ??= []).push({ id, rarity: x.rarity, image });
    continue;
  }
  if (real) {
    out.reprints.push({ id, of: real.id, set: SET, rarity: x.rarity, image });
    continue;
  }
  const h = handOf(x.name);
  const c = { id, set: SET, rarity: x.rarity, image, nameEn: x.name };
  const ja = h?.nameJa ?? NAMEJA[x.name] ?? (x.hp ? pokeJa(x.name) : undefined);
  if (ja) c.nameJa = ja;
  else problems.push(`日本語名なし: ${x.num} ${x.name}`);
  if (x.hp) {
    c.type = x.types.map((t) => T[t]);
    const st = stageOf(x.name);
    if (!st) problems.push(`段階不明: ${x.num} ${x.name}`);
    c.stage = st?.[0] ?? "basic";
    if (st?.[1] && c.stage !== "basic") c.evolvesFrom = st[1];
    c.rule = / ex$/.test(x.name) ? (/^Mega /.test(x.name) ? "mega_ex" : "ex") : "normal";
    c.hp = x.hp;
    if (x.weakness) c.weakness = T[x.weakness];
    c.retreat = x.retreat;
    if (x.ability) {
      c.ability = { nameEn: x.ability.name, textEn: x.ability.text };
      if (h?.ability?.nameJa) Object.assign(c.ability, { nameJa: h.ability.nameJa, ...(h.ability.textJa ? { textJa: h.ability.textJa } : {}) });
    }
    c.attacks = (x.attacks ?? []).map((a, i) => {
      const o = { cost: a.cost, ...(a.damage ? { damage: a.damage } : {}), nameEn: a.name, ...(a.text ? { textEn: a.text } : {}) };
      const ha = h?.attacks?.find((y) => y.nameEn === a.name) ?? (h?.attacks?.length === x.attacks.length ? h.attacks[i] : undefined);
      if (ha?.nameJa) o.nameJa = ha.nameJa;
      if (ha?.textJa) o.textJa = ha.textJa;
      return o;
    });
  } else {
    c.kind = TRAINER[x.name] ?? x.kind ?? h?.kind;
    if (!c.kind) problems.push(`トレーナーズの種類不明: ${x.num} ${x.name}`);
    c.text = { textEn: x.texts?.[0] ?? "" };
    if (h?.text?.textJa) c.text.textJa = h.text.textJa;
  }
  out.cards.push(c);
  base.set(s, c);
}

const header = `# 実装されたが元データ（PocketDecks）にまだ入っていないカード（Serebii のカード一覧から作ったもの。手で直さない）
# 出典: Serebii.net（${URL}）
# 日本語は先行公開のときの公式の情報（data/upcoming.yaml にあったもの）を引き継ぐ。ほかの日本語は translate.ts が公式訳・仮訳で埋める
`;
const doc = {
  sets: [{ code: SET, nameEn: process.env.NAME_EN ?? "Legend of the Silver Ocean", nameJa: process.env.NAME_JA ?? "銀海の伝説", date: process.env.DATE ?? "2026-12-16", source: URL }],
  cards: out.cards,
  reprints: out.reprints,
};
writeFileSync("data/upcoming-serebii.yaml", header + yaml.dump(doc, { lineWidth: 200, noRefs: true }));
console.log(`カード ${out.cards.length} / 絵違い ${out.cards.reduce((n, c) => n + (c.prints?.length ?? 0), 0)} / 再録 ${out.reprints.length}`);
for (const p of problems) console.log("!", p);
for (const r of out.reprints) console.log("再録", r.id, "←", r.of, cards.find((c) => c.id === r.of).nameEn);
