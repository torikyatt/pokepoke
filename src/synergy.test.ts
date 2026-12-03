// 相性判定のテスト。効果が「誰に効くか」まで見て結んでいるかを確かめる
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSynergy } from "./synergy.ts";
import { createEngine } from "./search/engine.ts";
import type { AppData } from "./types.ts";

const data: AppData = JSON.parse(readFileSync(join(import.meta.dirname, "data/app-data.json"), "utf8"));
const syn = createSynergy(data);
const engine = createEngine(data, { partners: syn.partners });
const byId = new Map(data.cards.map((c) => [c.id, c]));
const partnersOf = (id: string) => syn.partners(byId.get(id)!, 2000);
const reasonOf = (id: string, re: RegExp) => partnersOf(id).filter((p) => p.reasons.some((r) => re.test(r)));

describe("進化補助", () => {
  it("ふしぎなアメは2進化だけ", () => {
    const ps = reasonOf("a3-144", /進化ポケモン/);
    expect(ps.length).toBeGreaterThan(20);
    for (const p of ps) expect(p.card.stage).toBe("stage2");
  });
  it("そうじゅくエキス（草）は草の進化ポケモンだけ", () => {
    const ps = reasonOf("b1a-067", /進化ポケモン/);
    expect(ps.length).toBeGreaterThan(5);
    for (const p of ps) expect(p.card.type).toBe("grass");
  });
  it("ミクリは HP50以下の水ポケモンから進化する水ポケモンだけ", () => {
    const ps = reasonOf("b3b-068", /進化ポケモン/);
    expect(ps.length).toBeGreaterThan(0);
    for (const p of ps) {
      expect(p.card.type).toBe("water");
      expect(p.card.evolvesFrom.some((id) => (byId.get(id)!.hp ?? 999) <= 50)).toBe(true);
    }
  });
  it("自分を進化させる特性（コイキング）の相手は進化ラインに出るので、相性のいいカードには出さない", () => {
    expect(reasonOf("b1-050", /進化ポケモン/)).toHaveLength(0);
    const line = syn.evolutionLine(byId.get("b1-050")!).flatMap((l) => l.cards.map((c) => c.nameEn));
    expect(line).toContain("Gyarados");
  });
  it("進化ポケモンの側から見ても、関係ない進化補助は出ない", () => {
    // ギャラドス（水の1進化）: 草専用のそうじゅくエキスも、2進化専用のふしぎなアメも結ばない。コイキングの特性は結ぶ
    const gyarados = data.cards.find((c) => c.nameEn === "Gyarados" && c.evolvesFrom.includes("b1-050"))!;
    const g = partnersOf(gyarados.id).map((p) => p.card.id);
    expect(g).not.toContain("b1a-067");
    expect(g).not.toContain("a3-144");
    expect(g).not.toContain("b1-050"); // コイキングは進化ラインに出る
    // フシギバナ（草の2進化）: どちらも結ぶ
    const venusaur = data.cards.find((c) => c.nameEn === "Venusaur" && c.stage === "stage2")!;
    const v = partnersOf(venusaur.id).map((p) => p.card.id);
    expect(v).toContain("b1a-067");
    expect(v).toContain("a3-144");
  });
});

describe("相手の状態を見る効果", () => {
  it("アカギは相手のベンチにダメージを与えるカードと結ぶ", () => {
    const ps = reasonOf("a2-150", /相手のベンチにダメージ/);
    expect(ps.length).toBeGreaterThan(20);
    for (const p of ps) expect(p.card.tags.some((t) => t === "damage.bench" || t === "damage.spread")).toBe(true);
  });
  it("「相手がどくなら」はどくにできるカードとだけ結ぶ", () => {
    const poisonCond = data.cards.find((c) => c.tags.includes("cond.status.poison"))!;
    const ps = reasonOf(poisonCond.id, /できる$/).filter((p) => p.reasons.some((r) => /にできる/.test(r)));
    expect(ps.length).toBeGreaterThan(5);
    for (const p of ps) expect(p.card.tags).toContain("status.poison");
  });
});

describe("どのエネルギーを数えるか", () => {
  const tagsOf = (id: string) => byId.get(id)!.tags.filter((t) => t.startsWith("cond.energy") || t === "cond.retreat");
  it("このポケモン・自分の場・おたがい・相手・にげるコストを分ける", () => {
    expect(tagsOf("a4-132")).toEqual(["cond.energy.self"]); // ハピナス: このポケモンのエネの数
    expect(tagsOf("b2-059")).toEqual(["cond.energy.own"]); // ガラルギャロップ: 自分の場の超エネ
    expect(tagsOf("b2-017")).toEqual(["cond.energy.both"]); // オーガポンex: おたがいのバトルポケモンのエネ
    expect(tagsOf("b4-067")).toEqual(["cond.energy.opp"]); // スリーパー: 相手のバトルポケモンのエネ
    expect(tagsOf("a3b-028")).toEqual(["cond.energy.opp"]); // エーフィ: 相手のポケモン全員のエネ
    expect(tagsOf("a4-005")).toEqual(["cond.retreat"]); // モジャンボ: 相手のにげるコスト
  });
  it("相手のエネで強くなるカードは、エネ加速と「エネが多いほど強くなる」で結ばない", () => {
    for (const c of data.cards.filter((c) => c.tags.includes("cond.energy.opp") && !c.tags.some((t) => /^cond\.energy\.(self|own|both)$/.test(t)))) {
      expect(c.requires["supply.energy.many"], c.id).toBeUndefined();
    }
    const mew = data.cards.find((c) => c.accelTypes.includes("psychic") && c.supplies["supply.energy.many"]?.some((s) => !s.self))!;
    expect(syn.partners(mew, 200).filter((p) => p.card.tags.includes("cond.energy.opp") && p.reasons.some((r) => /エネが多いほど/.test(r)))).toHaveLength(0);
  });
  it("おたがいのエネの合計・相手より多いと強いワザは、エネ加速と結ぶ（同じ数・同じタイプは結ばない）", () => {
    expect(byId.get("b2-017")!.requires["supply.energy.many"]).toBeDefined(); // オーガポンex
    expect(byId.get("b4-069")!.requires["supply.energy.many"]).toBeUndefined(); // バリヤード: 同じ数なら
  });
});

describe("除いているものは指していることにしない", () => {
  it("結界のフィールド（メガシンカexをのぞく）は、メガシンカexを相手に出さない", () => {
    const field = data.cards.find((c) => c.nameEn === "Bounded Field")!;
    expect(field.refs.some((id) => byId.get(id)?.rule === "mega_ex")).toBe(false);
    expect(syn.partners(field, 200).filter((p) => p.card.rule === "mega_ex" && p.reasons.some((r) => /指定/.test(r)))).toHaveLength(0);
  });
});

describe("自分にしか効かない効果は他と結ばない", () => {
  it("自分にエネを付ける特性は「エネの数で強くなる」他のカードと結ばない", () => {
    const flareonEx = byId.get("a3b-009")!; // ブースターex: トラッシュの炎エネを自分に付ける
    expect(flareonEx.supplies["supply.energy.many"].every((s) => s.self)).toBe(true);
    expect(reasonOf("a3b-009", /自分のエネが多いほど/)).toHaveLength(0);
  });
  it("自分を入れ替えるワザ（ケーシィ）は、にげるが重いポケモンと結ばない", () => {
    expect(reasonOf("a1-115", /にげるエネが重い/)).toHaveLength(0);
  });
  it("名指しのにげる補助（シャリタツ → ヘイラッシャ）", () => {
    const ps = reasonOf("a2b-021", /にげるエネが重い/);
    for (const p of ps) expect(p.card.nameEn).toMatch(/Dondozo/);
  });
});

describe("慣れた人の知っているシナジー", () => {
  it("にじいろの洞窟 ↔ ハクリュー（りゅうのめぐみ）はお互いのいちばん上", () => {
    expect(partnersOf("b4-155")[0].card.id).toBe("b4-117");
    expect(partnersOf("b4-117")[0].card.id).toBe("b4-155");
  });
  it("にじいろの洞窟は、複数タイプのエネが要るポケモン（ドラゴン）と結ぶ", () => {
    const ps = reasonOf("b4-155", /複数タイプのエネ/);
    expect(ps.length).toBeGreaterThan(10);
    for (const p of ps) expect(p.card.attacks.some((a) => Object.keys(a.cost).filter((t) => t !== "colorless").length >= 2)).toBe(true);
  });
  it("レアコイル（ボルトチャージ）は場のエネを集めるカード（ミライドンex・マチス）と結び、雷タイプ全般とも結ぶ", () => {
    const top = partnersOf("a1-098").slice(0, 20).map((p) => p.card.nameEn);
    expect(top).toContain("Miraidon ex");
    expect(top).toContain("Lt. Surge");
    expect(reasonOf("a1-098", /雷タイプ/).length).toBeGreaterThan(30);
  });
});

describe("コインをやり直せるカード", () => {
  it("ビクティニは、コインを投げるワザを持つ炎ポケモンとだけ結ぶ", () => {
    const ps = reasonOf("pb-049", /コインを投げる/);
    expect(ps.length).toBeGreaterThan(5);
    for (const p of ps) {
      expect(p.card.type).toBe("fire");
      expect(p.card.attacks.some((a) => a.tags.some((t) => t.startsWith("coin.")))).toBe(true);
    }
  });
  it("サーフゴー（トレーナーズのコイン）は、コインを投げるトレーナーズとだけ結ぶ", () => {
    const ps = reasonOf("b4a-051", /コインを投げる/);
    expect(ps.length).toBeGreaterThan(0);
    for (const p of ps) expect(p.card.kind).not.toBe("pokemon");
  });
});

describe.skipIf(!data.meta)("実際の使われ方（攻略記事・大会データ）", () => {
  it("攻略記事の定番コンボ: レアコイル（ボルトチャージ）の上位に、ミライドンex とシトロン", () => {
    const top = partnersOf("a1-098").slice(0, 3);
    for (const id of ["b3a-019", "b1a-068"]) {
      const p = top.find((x) => x.card.id === id);
      expect(p, id).toBeDefined();
      expect(p!.reasons.some((r) => r.startsWith("定番コンボ"))).toBe(true);
    }
  });
  it("大会で一緒に使われる: メガルカリオex の上位に、ルカリオ（特性）といにしえの闘技場", () => {
    const top = partnersOf("b3-081").slice(0, 6).map((p) => p.card.id);
    expect(top).toContain("a2-092");
    expect(top).toContain("b3-154");
  });
  it("どのデッキにも入る定番（博士の研究）は、大会データだけでは結ばない", () => {
    const research = data.cards.find((c) => c.nameJa === "博士の研究")!;
    expect(reasonOf("b3-081", /大会で一緒に採用/).map((p) => p.card.id)).not.toContain(research.id);
  });
  it("大会で一緒に入る割合が 15% 以下の組は、相性の良いカードに出さない", () => {
    const low = data.cards
      .slice(0, 400)
      .flatMap((c) => reasonOf(c.id, /大会で一緒に採用（\d+%）/))
      .flatMap((p) => p.reasons.map((r) => /大会で一緒に採用（(\d+)%）/.exec(r)?.[1]).filter(Boolean).map(Number));
    expect(low.length).toBeGreaterThan(0);
    expect(low.every((n) => n > 15)).toBe(true);
  });
});

describe("対象が決まっている「山札からポケモンを持ってくる」", () => {
  it("ルチアは HP50以下のたねポケモンと結ぶ（それ以外とは結ばない）", () => {
    const ps = reasonOf("b1-226", /山札から/);
    expect(ps.length).toBeGreaterThan(50);
    for (const p of ps) {
      expect(p.card.stage).toBe("basic");
      expect(p.card.hp).toBeLessThanOrEqual(50);
    }
    // ポケモンの側からも、ルチアが相性のいいカードに出る
    expect(reasonOf("b1-196", /山札から/).map((p) => p.card.id)).toContain("b1-226");
  });
  it("セレナはメガシンカexだけ、モンスターボール（何でも持ってくる）は結ばない", () => {
    for (const p of reasonOf("b1a-069", /^山札から(手札に)?持ってこられる$/)) expect(p.card.rule).toBe("mega_ex");
    expect(reasonOf("pa-005", /^山札から(手札に)?持ってこられる$/)).toHaveLength(0);
  });
});

describe("トレーナーズの効く相手（効果文を読んで書いた表）", () => {
  it("エリカ・リーフマントは草ポケモンだけ", () => {
    for (const id of ["a1-219", "a3-147"]) {
      const ps = reasonOf(id, /草ポケモン/);
      expect(ps.length).toBeGreaterThan(50);
      for (const p of ps) expect(p.card.type).toBe("grass");
    }
  });
  it("サイキッカーはワザ「サイコキネシス」を持つポケモンだけ", () => {
    const ps = reasonOf("b4-150", /サイコキネシス/);
    expect(ps.length).toBeGreaterThan(5);
    for (const p of ps) expect(p.card.attacks.some((a) => a.nameEn === "Psychic")).toBe(true);
  });
  it("ヘビーメットはにげる3以上、リーリエは2進化だけ", () => {
    for (const p of reasonOf("b1-219", /にげる3以上/)) expect(p.card.retreat).toBeGreaterThanOrEqual(3);
    for (const p of reasonOf("a3-155", /2進化/)) expect(p.card.stage).toBe("stage2");
  });
  it("ロケット団のボスは、相手のベンチを狙うポケモンと結ぶ", () => {
    const ids = reasonOf("b4a-071", /ベンチ攻撃/).map((p) => p.card.id);
    expect(ids).toContain("b4-061"); // エレザード
    expect(ids).toContain("a4a-020"); // スイクンex（相手のベンチの数で強くなる）
  });
  it("ポケモンの側からも、効くトレーナーズが出る", () => {
    const venusaur = data.cards.find((c) => c.nameEn === "Venusaur" && c.stage === "stage2")!;
    const ids = partnersOf(venusaur.id).map((p) => p.card.id);
    for (const id of ["a1-219", "a3-147", "a3-155"]) expect(ids).toContain(id); // エリカ・リーフマント・リーリエ
  });
});

describe("進化ライン", () => {
  it("別のパックのものも含めて、進化できるカードを全部出す", () => {
    const line = syn.evolutionLine(byId.get("b3-079")!); // リオル
    const names = line.flatMap((l) => l.cards.map((c) => c.id));
    for (const id of ["a2-091", "pa-059", "b3-079", "a2-092", "a2b-043", "b3-080", "b3-081"]) expect(names).toContain(id);
    expect(line.map((l) => l.label)).toEqual(["たね", "1進化"]);
  });
  it("進化前・進化後のカードは相性のいいカードに出さない（同じ段の ex などは、一緒に使うことがあるので出してよい）", () => {
    for (const id of ["b3-081", "a2-092", "b3a-020", "pb-011"]) {
      const c = byId.get(id)!;
      const lineNames = new Set([c.nameEn, ...syn.evolutionLine(c).filter((l) => !l.cards.includes(c)).flatMap((l) => l.cards.map((x) => x.nameEn))]);
      for (const p of partnersOf(id)) expect(lineNames.has(p.card.nameEn)).toBe(false);
    }
  });
});

describe("化石の進化ライン", () => {
  it("かいのカセキ → オムナイト → オムスター（化石の詳細でも、オムナイトの詳細でも）", () => {
    for (const id of ["a1-216", "a1-081"]) {
      const line = syn.evolutionLine(byId.get(id)!);
      expect(line.map((l) => l.cards[0].nameEn)).toEqual(["Helix Fossil", "Omanyte", "Omastar"]);
      expect(line[0].fossil).toBe(true);
    }
  });
});

describe("タイプの名指しを守る", () => {
  it("メガルカリオex（闘）に、水・鋼だけを加速するマナフィ・ディアルガexは出さない", () => {
    const ids = partnersOf("b3-081").map((p) => p.card.id);
    expect(ids).not.toContain("pa-048");
    expect(ids).not.toContain("a2-119");
    // 無色エネを付けるレジギガス・エネコロロでは、闘エネ指定の条件は満たせない
    expect(ids).not.toContain("b3-134");
    expect(ids).not.toContain("a3-130");
  });
  it("マナフィの効果から結ぶ相手は水のポケモンだけ", () => {
    for (const p of partnersOf("pa-048")) {
      const rule = p.reasons.every((r) => !/^定番コンボ|^大会で一緒|名指し/.test(r));
      if (rule && p.card.kind === "pokemon" && p.card.type !== "colorless") expect([p.card.type, ...p.card.attacks.flatMap((a) => Object.keys(a.cost))]).toContain("water");
    }
  });
  it("「[R], [W], or [L] Energy」のような並べ書きも全部のタイプとして読む", async () => {
    const { typesBefore } = await import("./card-text.ts");
    expect(typesBefore("Move a [R], [W], or [L] Energy from your Benched Pokémon", "Energy")).toEqual(["fire", "water", "lightning"]);
    // [C] は「どのタイプでも」ではなく無色エネ（レジギガス）
    expect(typesBefore("Take a [C] Energy from your Energy Zone", "Energy")).toEqual(["colorless"]);
  });
});

describe("エネの基本ルール", () => {
  it("無色の要求はどのタイプのエネでも払える。タイプ指定の要求は無色エネでは払えない", async () => {
    const { canPay } = await import("./synergy.ts");
    expect(canPay(["water"], "colorless")).toBe(true);
    expect(canPay(["colorless"], "colorless")).toBe(true);
    expect(canPay(undefined, "colorless")).toBe(true);
    expect(canPay(["colorless"], "fighting")).toBe(false);
    expect(canPay(undefined, "fighting")).toBe(false);
    expect(canPay(["fighting"], "fighting")).toBe(true);
    expect(canPay(["water"], "fighting")).toBe(false);
  });
});

describe("にげる封じは状態異常ではない", () => {
  const byName = (n: string) => data.cards.filter((c) => c.nameJa === n);
  const kingdra = byName("キングドラex")[0];
  it("キングドラexに、状態異常の相手に強いアブソル・ロケット団のブーバーを出さない", () => {
    const names = syn.partners(kingdra, 200).map((p) => p.card.nameJa);
    expect(names).not.toContain("アブソル");
    expect(names).not.toContain("ロケット団のブーバー");
  });
  it("足止めできるので、相手を引っ張り出す・入れ替えるナツメ・アカギと結ぶ", () => {
    const top = syn.partners(kingdra, 12).map((p) => p.card.nameJa);
    expect(top).toContain("ナツメ");
    expect(top).toContain("アカギ");
  });
  it("「状態異常」で探しても、にげる封じのカードは出ない", () => {
    expect(engine.search("状態異常", 200).map((h) => h.card.nameJa)).not.toContain("キングドラex");
  });
});

describe("定番の組み合わせの中心（hub）", () => {
  it("ルチア＋リーシャン＋コイルは、ルチアとそれぞれを結ぶだけ（リーシャンとコイルは結ばない）", () => {
    const by = new Map(data.cards.map((c) => [c.id, c.nameJa]));
    const chingling = data.cards.find((c) => c.nameJa === "リーシャン")!;
    const others = syn.combos(chingling).flatMap((cb) => cb.cards.filter((id) => id !== chingling.id).map((id) => by.get(id)));
    expect(others).toContain("ルチア");
    expect(others).not.toContain("コイル");
  });
});

describe("状態異常の重ねがけ", () => {
  const statusOf = (c: AppData["cards"][number]) => ["poison", "burn", "sleep", "paralysis", "confusion"].filter((k) => c.supplies[`supply.status.${k}`]);
  it("状態異常は5種類だけ（にげる封じ・ワザ封じは含まない）", () => {
    const kids = data.tags.filter((t) => t.parent === "status").map((t) => t.id).sort();
    expect(kids).toEqual(["status.burn", "status.confusion", "status.paralysis", "status.poison", "status.sleep"]);
  });
  it("ねむり・マヒ・こんらんだけにするカードどうしは「重ねて」で結ばない（上書きされる）", () => {
    const ow = data.cards.filter((c) => statusOf(c).length && statusOf(c).every((k) => ["sleep", "paralysis", "confusion"].includes(k)));
    for (const c of ow)
      for (const p of syn.partners(c, 300))
        if (p.reasons.some((r) => r.includes("重ねて"))) expect(statusOf(p.card).some((k) => k === "poison" || k === "burn")).toBe(true);
  });
  it("やけどにするバクフーンは、どくにするカードと「重ねてかけられる」で結ぶ", () => {
    const typh = data.cards.find((c) => c.nameJa === "バクフーン" && statusOf(c).includes("burn"))!;
    expect(syn.partners(typh, 100).some((p) => p.reasons.includes("どくとやけどは重ねてかけられる"))).toBe(true);
  });
});

describe("進化ライン", () => {
  const lineOf = (nameEn: string) => {
    const c = data.cards.find((c) => c.nameEn === nameEn)!;
    return createSynergy(data).evolutionLine(c).map((l) => new Set(l.cards.map((x) => x.nameEn)));
  };
  it("ルカリオの段に、メガルカリオex も並ぶ（どちらから見ても）", () => {
    for (const n of ["Lucario", "Mega Lucario ex", "Riolu"]) expect(lineOf(n).at(-1)!.has("Mega Lucario ex") && lineOf(n).at(-1)!.has("Lucario")).toBe(true);
  });
  it("リザードンの段に、リザードンex・メガリザードンX/Yex も並ぶ", () => {
    const top = lineOf("Charizard").at(-1)!;
    for (const n of ["Charizard ex", "Mega Charizard X ex", "Mega Charizard Y ex"]) expect(top.has(n)).toBe(true);
  });
  it("ex は進化前のポケモンとは別（ピカチュウex はライチュウに、ポッチャマex はポッタイシに進化できない）", () => {
    expect(lineOf("Pikachu ex").map((l) => [...l].join())).toEqual(["Pikachu ex"]);
    expect(lineOf("Piplup ex").map((l) => [...l].join())).toEqual(["Piplup ex"]);
    expect(lineOf("Pikachu")[0].has("Pikachu ex")).toBe(false);
    expect(lineOf("Raichu")[0].has("Pikachu ex")).toBe(false);
    expect(lineOf("Prinplup")[0].has("Piplup ex")).toBe(false);
  });
  it("イーブイex は特性「ブイブイしんか」でイーブイから進化するポケモンに進化できる", () => {
    const line = lineOf("Eevee ex");
    expect(line[0].has("Eevee")).toBe(true);
    for (const n of ["Vaporeon", "Jolteon", "Flareon", "Umbreon"]) expect(line[1].has(n)).toBe(true);
    expect(lineOf("Vaporeon")[0].has("Eevee ex")).toBe(true);
  });
  it("別のポケモン（シャワーズとサンダース）は同じ段に並べない", () => {
    expect(lineOf("Vaporeon").at(-1)!.has("Jolteon")).toBe(false);
  });
});

describe("ワザのエネの色", () => {
  it("フライゴンex（草・闘）の相性の上位に、色が合わない雷・悪のアタッカーを出さない（草のジュナイパーexは出す）", () => {
    const flygon = data.cards.find((c) => c.nameJa === "フライゴンex")!;
    const top = partnersOf(flygon.id).slice(0, 12).map((p) => p.card.nameJa);
    for (const n of ["ストリンダーex（ローなすがた）", "バルジーナ", "ロケット団のサンダーex"]) expect(top).not.toContain(n);
    expect(top).toContain("ジュナイパーex");
  });
});

describe("どちらも〇〇と相性がいい", () => {
  it("理由に名前を出すカードは、相性のいいカードの一覧に出ている", () => {
    for (const c of data.cards.slice(0, 600)) {
      const ps = partnersOf(c.id);
      const names = new Set(ps.map((p) => p.card.nameJa));
      for (const p of ps)
        for (const r of p.reasons) {
          const m = /^どちらも(.+?)(など)?と相性がいい$/.exec(r);
          if (m && !m[1].endsWith("ポケモン")) for (const n of m[1].split("・")) expect(names.has(n)).toBe(true);
        }
    }
  });
  it("自分のエネを捨てるカードは、トラッシュの枚数で強くなるカード（サポート・グッズ・ポケモンを数える）とは結ばない", () => {
    const flygon = data.cards.find((c) => c.nameJa === "フライゴンex")!;
    const names = partnersOf(flygon.id).map((p) => p.card.nameJa);
    for (const n of ["シャンデラ", "ハカドッグ", "ロトムex"]) expect(names).not.toContain(n);
    expect(partnersOf(flygon.id).flatMap((p) => p.reasons).join()).not.toMatch(/シャンデラ|ハカドッグ/);
  });
});

describe("トラッシュに送るカードと数えるカードの種類", () => {
  const linked = (need: string, give: string) => {
    const c = data.cards.find((x) => x.nameJa === need)!;
    return partnersOf(c.id).some((p) => p.card.nameJa === give && p.reasons.some((r) => /トラッシュを増やせる/.test(r)));
  };
  it("サポートを数えるシャンデラに、ポケモン（クレッフィ）を送るカードは結ばない", () => expect(linked("シャンデラ", "クレッフィ")).toBe(false));
  it("どうぐはグッズとは別の種類: グッズを数えるロトムexに、どうぐを捨てるヤドキングは結ばない", () => expect(linked("ロトムex", "ヤドキング")).toBe(false));
  it("超ポケモンを数えるハカドッグに、水ポケモンを捨てるギャラドスは結ばない（超のクレッフィは結ぶ）", () => {
    expect(linked("ハカドッグ", "ギャラドス")).toBe(false);
    expect(linked("ハカドッグ", "クレッフィ")).toBe(true);
  });
  it("ポケモンなら何でも数えるヒスイゾロアークexには、ベンチのポケモンを捨てるギャラドスも結ぶ", () => expect(linked("ヒスイゾロアークex", "ギャラドス")).toBe(true));
});

describe("名前指定の理由", () => {
  it("名前そのものでなく、メガシンカexというくくりで指しているときは「メガシンカexを指定」と書く", () => {
    const lucario = data.cards.find((c) => c.nameJa === "メガルカリオex")!;
    const serena = partnersOf(lucario.id).find((p) => p.card.nameJa === "セレナ")!;
    expect(serena.reasons).toContain("効果でメガシンカexを指定");
    expect(serena.reasons.join()).not.toMatch(/名指し/);
  });
  it("名前そのもので指しているときだけ「名指し」と書く", () => {
    const nidoF = data.cards.find((c) => c.nameJa === "ニドラン♀")!;
    expect(partnersOf(nidoF.id).find((p) => p.card.nameJa === "ニドラン♂")!.reasons).toContain("効果で「ニドラン♂」を名指し");
  });
});

describe("付ける相手が決まったトラッシュのエネ加速・ベンチに出すカード", () => {
  const syn2 = createSynergy(data);
  const ps = (id: string) => syn2.partners(data.cards.find((c) => c.id === id)!);
  it("ルギアex: ハクリュー（ドラゴンにだけ）・ルザミーネ・オーリム博士は下のほうに、ぎんいろのはねがいちばん上", () => {
    const p = ps("c2-x01");
    expect(p[0].card.nameEn).toBe("Silver Feather");
    const dragonair = p.find((x) => x.card.nameEn === "Dragonair");
    if (dragonair) {
      expect(dragonair.score).toBeLessThan(1);
      expect(dragonair.reasons[0]).toContain("ドラゴンポケモンに付ける");
    }
    // 弱い結びつきからの「どちらも〇〇と相性がいい」も出さない
    expect(p.some((x) => x.reasons.some((r) => r.includes("ルザミーネ")))).toBe(false);
  });
  it("相手のベンチに出すカード（ポケモンの笛・ロケット団のボス）・別のタイプを出すカードは、自分の雷ポケモンを数えるピカチュウexと結ばない", () => {
    const names = ps("a1-096").filter((x) => x.reasons.includes("ベンチを埋められる")).map((x) => x.card.nameEn);
    for (const n of ["Pokémon Flute", "Team Rocket's Boss", "Starly"]) expect(names).not.toContain(n);
  });
});
