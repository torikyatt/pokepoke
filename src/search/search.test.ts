// 検索の受け入れテスト（SPEC 7）。期待カードは実データから選んだ。
// 事前に npm run build-index で src/data/app-data.json を作っておく（npm test が自動でやる）
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine, effectsOf, enKey } from "./engine.ts";
import { createSynergy } from "../synergy.ts";
import { normalize } from "./normalize.ts";
import { sortHits } from "../pool.ts";
import type { AppData } from "../types.ts";
import { EXAMPLES_EN, EXAMPLES_JA, pickExamples } from "../examples.ts";

const data: AppData = JSON.parse(readFileSync(join(import.meta.dirname, "../data/app-data.json"), "utf8"));
const engine = createEngine(data, { partners: createSynergy(data).partners });
const ids = (q: string, n = 50) => engine.search(q).slice(0, n).map((h) => h.card.id);

describe("正規化", () => {
  it("カタカナ・エネルギー・長音・全角をそろえる", () => {
    expect(normalize("エネルギー")).toBe("えね");
    expect(normalize("ＨＰ１００")).toBe("hp100");
    expect(normalize("ピカチュウ")).toBe(normalize("ぴかちゅう"));
    expect(normalize("ゲッコウガ")).toBe("げつこうが");
  });
});

describe("受け入れテスト", () => {
  it("トラッシュの枚数によって効果が変わる系のカード", () => {
    const top = ids("トラッシュの枚数によって効果が変わる系のカード", 10);
    // シャンデラ（サポートの枚数）・ハカドッグ・ヒスイゾロアークex・ロトムex（グッズの枚数）
    for (const id of ["b2-069", "b2a-053", "b3b-060", "b4-055"]) expect(top).toContain(id);
  });

  it("攻撃の必要エネが水1個であとは無色でいいカード", () => {
    const hits = engine.search("攻撃の必要エネが水1個であとは無色でいいカード");
    expect(hits.length).toBeGreaterThan(10);
    for (const h of hits) expect(h.card.attacks.some((a) => a.cost.water === 1 && a.costTyped === 1)).toBe(true);
    expect(hits.map((h) => h.card.id)).toContain("a1-054"); // カメール「スプラッシュ」水＋無色
  });

  it("ワザのエネのタイプとポケモンのタイプを別々に指定できる（3エネ以下無色技　水ポケモン）", () => {
    const conds = engine.parse("3エネ以下無色技　水ポケモン").map((c) => c.kind);
    expect(conds).toEqual(expect.arrayContaining(["costTyped", "costTotal", "type"]));
    const hits = engine.run(engine.parse("3エネ以下無色技　水ポケモン"), 500);
    expect(hits.length).toBeGreaterThan(10);
    for (const h of hits) {
      expect(h.card.type).toBe("water");
      expect(h.card.attacks.some((a) => a.costTyped === 0 && a.costTotal <= 3)).toBe(true);
    }
    // 「水技」はワザに水エネが要ること（ポケモンのタイプは「草ポケモン」のほうで絞る）
    const water = engine.run(engine.parse("水技 草ポケモン"), 500);
    for (const h of water) expect(h.card.attacks.some((a) => (a.cost.water ?? 0) > 0)).toBe(true);
  });

  it("相手の〇〇を妨害 → その種類の妨害（サポート・グッズ・どうぐ）", () => {
    const tagsOf = (q: string) => engine.parse(q).flatMap((c) => (c.kind === "tag" ? [c.tag] : []));
    expect(tagsOf("相手のサポートを妨害")).toEqual(["disrupt.lock.supporter"]);
    expect(tagsOf("相手のグッズを妨害")).toEqual(["disrupt.lock.item"]);
    expect(tagsOf("相手の道具を妨害")).toEqual(["disrupt.tool"]);
    expect(tagsOf("サポートを邪魔する")).toEqual(["disrupt.lock.supporter"]);
  });

  it("読めなかった言葉を返す（ほかの言葉で当たっていても）", () => {
    expect(engine.explain("コインでもふもふ").unread.length).toBe(1); // 辞書に無い言葉
    expect(engine.explain("コインでエネ付与").unread).toEqual([]); // 辞書に足した
    expect(engine.explain("相手をねむらせて逃げられなくする").unread).toEqual(["ねむらせ"]);
    expect(engine.explain("コインでエネ加速").unread).toEqual([]);
    expect(engine.explain("トラッシュからグッズを拾ってくる").unread).toEqual([]);
    expect(engine.explain("相手を毒にしたい").unread).toEqual([]);
    // ワザ名・特性名で探しただけなら、読めなかった言葉にしない
    expect(engine.explain("かおりのわな").unread).toEqual([]);
    expect(engine.explain("つるのムチ").unread).toEqual([]);
  });

  it("相手のポケモンを手札に戻す → 手札・山札にもどす（ポケモンを持ってくる・回収 には読まない）", () => {
    const tagsOf = (q: string) => engine.parse(q).flatMap((c) => (c.kind === "tag" ? [c.tag] : []));
    expect(tagsOf("相手のポケモンを手札に戻す")).toEqual(["field.bounce"]);
    expect(tagsOf("ポケモンを手札に加える")).toEqual(["draw.search_pokemon"]);
  });

  it("ワザ名・特性名だけで探すと、そのワザ・特性を持つカード（辞書の言葉に分けない）", () => {
    const has = (q: string, name: string) => engine.search(q, 999).every((h) => [...(h.card.ability ? [h.card.ability] : []), ...h.card.attacks].some((e) => e.nameJa === name || e.nameEn === name));
    expect(engine.search("つるのムチ", 999).length).toBeGreaterThan(3);
    expect(has("つるのムチ", "つるのムチ")).toBe(true);
    expect(has("ハイドロポンプ", "ハイドロポンプ")).toBe(true);
    expect(has("vine whip", "Vine Whip")).toBe(true);
    // 辞書の言葉でもあるもの（タイプ名など）は、これまでどおり
    expect(engine.parse("ほのお").map((c) => c.kind)).toEqual(["type"]);
  });

  it("検索ワードの集計から: 残り無色エネ・〇エネを含む技・アグロ", () => {
    const u = (q: string) => engine.explain(q).unread;
    expect(u("雷１ 残り無色エネ 2進化")).toEqual([]);
    const rest = engine.run(engine.parse("雷エネ１ 残り無色わざ 2進化"), 99);
    expect(rest.length).toBeGreaterThan(0);
    for (const h of rest) expect(h.card.attacks.some((a) => a.cost.lightning === 1 && a.costTyped === 1)).toBe(true);
    // 「無色エネを含む技」は無色エネを1つ以上使うワザ（無色だけ、ではない）
    const inc = engine.run(engine.parse("無色エネを含む技 水ポケモン 2進化"), 99);
    expect(inc.length).toBeGreaterThan(0);
    for (const h of inc) expect(h.card.type === "water" && h.card.attacks.some((a) => (a.cost.colorless ?? 0) > 0)).toBe(true);
    expect(engine.parse("無色エネ 含む技").map((c) => c.id)).toEqual(["costHas:colorless"]);
    // 「アグロ」: 2エネ以下で70ダメージ以上のワザを持つ、たね・1進化の ex
    const aggro = engine.search("アグロ", 999);
    expect(aggro.map((h) => h.card.nameJa)).toContain("エーフィex");
    for (const h of aggro) {
      expect(h.card.rule !== "normal" && (h.card.stage === "basic" || h.card.stage === "stage1")).toBe(true);
      expect(h.card.attacks.some((a) => a.costTotal <= 2 && (a.damage ?? 0) >= 70)).toBe(true);
    }
  });

  it("ベンチから攻撃できる（ゲッコウガ・ダークライex）と、ベンチに攻撃できる（ベンチ狙撃）を分ける", () => {
    const tagsOf = (q: string) => engine.parse(q).flatMap((c) => (c.kind === "tag" ? [c.tag] : []));
    expect(tagsOf("ベンチから攻撃できる")).toEqual(["damage.direct.bench"]);
    expect(tagsOf("ベンチに攻撃")).toEqual(["damage.bench"]);
    const names = engine.search("ベンチからダメージを与えられる特性", 99).map((h) => h.card.nameJa);
    for (const n of ["ゲッコウガ", "ダークライex"]) expect(names).toContain(n);
    expect(names).not.toContain("サンダースex"); // バトル場にいるときだけ
    expect(engine.explain("ベンチからダメージを与えられる特性").unread).toEqual([]);
  });

  it("エネ加速できる炎のカード", () => {
    const all = ids("エネ加速できる炎のカード");
    // ブーバー・リザードンex（エネゾーンから自分へ）、ブースター（ベンチへ）、カキ（サポート）
    for (const id of ["a2-023", "a2b-010", "a3b-008", "a3-150"]) expect(all).toContain(id);
    for (const h of engine.search("エネ加速できる炎のカード")) expect(h.card.type === "fire" || h.card.typeRefs.includes("fire")).toBe(true);
  });

  it("ベンチに攻撃できる雷ポケモン", () => {
    const hits = engine.search("ベンチに攻撃できる雷ポケモン");
    for (const id of ["a1a-026", "a4-070", "a2-060"]) expect(hits.map((h) => h.card.id)).toContain(id);
    for (const h of hits) {
      expect(h.card.type).toBe("lightning");
      expect(h.card.tags).toContain("damage.bench");
    }
  });

  it("にげるエネ0のたね", () => {
    const hits = engine.search("にげるエネ0のたね");
    expect(hits.length).toBeGreaterThan(5);
    for (const h of hits) {
      expect(h.card.stage).toBe("basic");
      expect(h.card.retreat).toBe(0);
    }
    expect(hits.map((h) => h.card.id)).toContain("a3-078"); // アブリー
  });

  it("相手の手札を減らすサポート", () => {
    const top = ids("相手の手札を減らすサポート", 5);
    for (const id of ["a2-155", "a4-158"]) expect(top).toContain(id); // マーズ・シルバー
    for (const h of engine.search("相手の手札を減らすサポート")) expect(h.card.kind).toBe("supporter");
  });

  it("コインで火力が上がるワザ", () => {
    const hits = engine.search("コインで火力が上がるワザ");
    const top = hits.slice(0, 20).map((h) => h.card.id);
    for (const id of ["a1-022", "a1-026", "a1-102"]) expect(top).toContain(id); // ナッシー・カイロス・サンダース
    for (const h of hits.slice(0, 20)) {
      expect(h.card.attacks.some((a) => a.damageVariable && a.tags.some((t) => t.startsWith("coin.")))).toBe(true);
    }
  });

  it("ダメージを受けないようにするワザ", () => {
    const hits = engine.search("ダメージを受けないようにするワザ");
    expect(hits.map((h) => h.card.id).slice(0, 10)).toContain("a1-140"); // ダグトリオ「あなをほる」
    for (const h of hits) expect(h.card.attacks.some((a) => a.tags.includes("defense.no_damage"))).toBe(true);
  });
});

describe("その他の検索", () => {
  it("ゆるい言い回し: 語順・助詞・活用・挟まった言葉が違っても、いちばん詳しいタグ1つに読み取る", () => {
    const tags = (q: string) => engine.parse(q).map((c) => ("tag" in c ? c.tag : c.kind));
    expect(tags("グッズをトラッシュから拾ってくる")).toEqual(["draw.recover.item"]);
    expect(tags("ポケモンをトラッシュから手札に戻せるカード")).toEqual(["draw.recover.pokemon"]);
    expect(tags("トラッシュのサポートを再利用したい")).toEqual(["draw.recover.supporter"]);
    expect(tags("デッキのグッズを持ってこれる")).toEqual(["draw.search_trainer.item"]);
    expect(tags("山札からサポートを探してくれる")).toEqual(["draw.search_trainer.supporter"]);
    expect(tags("逃げるためのエネを減らす")).toEqual(["energy.cost_down.retreat"]);
    expect(tags("ダメージを受けなくなる")).toEqual(["defense.no_damage"]);
    expect(tags("気絶させたらポイントが増える")).toEqual(["point.on_ko"]);
    expect(tags("相手のバトルポケモンを入れ替えさせる")).toEqual(["disrupt.switch_opp"]);
    expect(tags("ベンチのポケモンにエネルギーをつける")).toEqual(["energy.accel.other"]);
  });
  it("ゆるい読み取りでも、すでに当たったタグを勝手に狭めたり、種類の絞り込みを消したりしない", () => {
    const tags = (q: string) => engine.parse(q).map((c) => ("tag" in c ? c.tag : c.kind));
    expect(tags("エネ加速できる炎のカード")).toEqual(["energy.accel", "type"]);
    expect(tags("トラッシュからポケモンを回収するサポート")).toEqual(["draw.recover.pokemon", "cardKind"]);
    expect(tags("コインを投げて相手をマヒ")).toContain("status.paralysis");
  });
  it("グッズで探すと、どうぐ（グッズとは別の種類）もグッズの後ろに出る", () => {
    expect(engine.search("山札から グッズ", 99).map((h) => h.card.nameJa)).toContain("旅の行商人"); // どうぐを持ってくる
    const kinds = engine.search("グッズ", 999).map((h) => h.card.kind);
    expect(kinds).toContain("tool");
    expect(kinds.lastIndexOf("item")).toBeLessThan(kinds.indexOf("tool"));
    expect(engine.search("どうぐ", 999).every((h) => h.card.kind === "tool")).toBe(true);
  });
  it("「ワザ」の指定は、どうぐ・グッズを指定したときはその効果を見る", () => {
    expect(ids("ワザの火力を上げるどうぐ").length).toBeGreaterThan(0);
  });
  it("「トラッシュから ポケモン／グッズ」は空白・語順・「の」があっても、何をトラッシュから持ってくるかで探せる", () => {
    const tagOf = (q: string) => engine.parse(q).map((c) => ("tag" in c ? c.tag : c.kind));
    for (const q of ["トラッシュから ポケモン", "トラッシュからポケモン", "ポケモン トラッシュから"]) expect(tagOf(q)).toEqual(["draw.recover.pokemon"]);
    for (const q of ["トラッシュから グッズ", "トラッシュの グッズ", "グッズ トラッシュから"]) expect(tagOf(q)).toEqual(["draw.recover.item"]);
    expect(tagOf("山札から サポート")).toEqual(["draw.search_trainer.supporter"]);
    expect(ids("トラッシュから ポケモン")).toContain("a2a-073"); // カンナギタウンの長老
    expect(ids("トラッシュから グッズ")).toContain("b4a-025"); // ロケット団のヤドン
  });
  it("「トラッシュ」の頭の「と」を助詞として削らない", () => {
    expect(engine.parse("トラッシュから").map((c) => ("term" in c ? c.term : ""))).toEqual(["とらつしゆから"]);
  });
  it("多くのカードに出てくる言葉（相手・使える）は、ほかに条件があれば絞り込みに使わない", () => {
    expect(engine.parse("1エネで使える").map((c) => c.kind)).toEqual(["costTotal"]);
    expect(engine.parse("相手の山札を削る").map((c) => c.kind)).toEqual(["tag"]);
  });
  it("「ノーダメージ」と「ワザのダメージを上げる」を取り違えない", () => {
    expect(engine.parse("ノーダメージ").map((c) => ("tag" in c ? c.tag : c.kind))).toEqual(["defense.no_damage"]);
    expect(engine.parse("ワザのダメージを上げる").map((c) => ("tag" in c ? c.tag : c.kind))).toContain("damage.boost");
  });
  it("例の「トラッシュの枚数で変わる」は、トラッシュの枚数で変わるカードだけ（「変わる」で広いタグに広がらない）", () => {
    expect(ids("トラッシュの枚数で変わる").sort()).toEqual(["b2-069", "b2a-053", "b3b-060", "b4-055", "c2-033"]); // c2-033: ロトム「ジャンクスパーク」（銀海の伝説）
  });
  it("1つの言葉が親子のタグに当たるときは両方使う（相手の手札を減らすサポート）", () => {
    expect(ids("相手の手札を減らすサポート").length).toBeGreaterThanOrEqual(5);
  });
  it("タグになる言葉でも、カードの文にその言葉があれば当てる（2進化 サポート）", () => {
    const hits = engine.search("2進化 サポート");
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) {
      expect(h.card.kind).toBe("supporter");
      expect(effectsOf(h.card).some((e) => (e.textJa ?? "").includes("2進化"))).toBe(true);
    }
  });
  it("カードの種類（サポート）は文では当てない", () => {
    expect(engine.search("サポート", 200).every((h) => h.card.kind === "supporter")).toBe(true);
  });
  it("カード名で引ける", () => {
    expect(ids("ピカチュウex", 5)).toContain("a1-096");
  });
  it("HPやダメージの数値条件", () => {
    for (const h of engine.search("HP150以上の水ポケモン")) {
      expect(h.card.hp).toBeGreaterThanOrEqual(150);
      expect(h.card.type).toBe("water");
    }
    for (const h of engine.search("120ダメ以上のワザ")) expect(h.card.attacks.some((a) => (a.maxDamage ?? a.damage ?? 0) >= 120)).toBe(true);
  });
  it("他TCGの言葉（墓地・ハンデス）", () => {
    expect(engine.parse("墓地からエネをつける").some((c) => c.kind === "tag" && c.tag === "energy.accel.trash")).toBe(true);
    expect(engine.parse("ハンデス").some((c) => c.kind === "tag" && c.tag.startsWith("disrupt.hand"))).toBe(true);
  });
  it("何にも当たらない検索文は条件ゼロ", () => {
    expect(engine.parse("あいうえお").filter((c) => c.kind !== "text")).toHaveLength(0);
  });
});

describe("ベビーポケモン", () => {
  it("ベビー・ベイビー・ベイビィ・ベビィのどれでも引ける", () => {
    for (const q of ["ベビー", "ベイビー", "ベイビィ", "ベビィポケモン"]) {
      const hits = engine.search(q);
      expect(hits.length).toBeGreaterThanOrEqual(14);
      for (const h of hits) expect(h.card.groups).toContain("baby");
    }
  });
});

describe.skipIf(!data.meta)("実際の使われ方で探す", () => {
  const top = (q: string, n = 10) => engine.run(engine.parse(q), Infinity).sort((a, b) => b.score - a.score).slice(0, n).map((h) => h.card.id);
  it("「メガルカリオexデッキ」はそのデッキでよく使われるカード", () => {
    const ids = top("メガルカリオexデッキ");
    expect(ids).toContain("b3-081");
    expect(ids).toContain("a2-092");
  });
  it("「ミライドンexと相性がいいカード」はレアコイルが上位", () => {
    expect(top("ミライドンexと相性がいいカード", 3)).toContain("a1-098");
  });
  it("「大会でよく使われるサポート」はサポートだけで、アカギが入る", () => {
    const hits = engine.search("大会でよく使われるサポート", 20);
    expect(hits.every((h) => h.card.kind === "supporter")).toBe(true);
    expect(hits.map((h) => h.card.id)).toContain("a2-150");
  });
});

describe("英語で探す", () => {
  const kinds = (q: string) => engine.parse(q).map((c) => c.kind);
  it("タグ・タイプ・数値を英語の言い方から読む", () => {
    const conds = engine.parse("fire energy acceleration");
    expect(conds.map((c) => c.id)).toEqual(expect.arrayContaining(["type:fire", "tag:energy.accel"]));
    expect(engine.parse("hp 150+ metal pokemon").map((c) => c.id)).toEqual(expect.arrayContaining(["hp:ge150", "type:metal"]));
    expect(engine.parse("basic with free retreat").map((c) => c.id)).toEqual(expect.arrayContaining(["retreat:eq0", "stage:basic"]));
    expect(engine.parse("weak to fighting").map((c) => c.id)).toContain("weakness:fighting");
  });
  it("語尾が変わっても当たる（searches → search）", () => {
    const hits = engine.search("item that searches pokemon");
    expect(hits.map((h) => h.card.nameEn)).toContain("Poké Ball");
    expect(hits.every((h) => h.card.kind === "item")).toBe(true);
  });
  it("英語のカード名（アクセント記号・アポストロフィなし）", () => {
    expect(engine.search("pokedex")[0].card.nameEn).toBe("Pokédex");
    expect(engine.search("professors research")[0].card.nameEn).toBe("Professor's Research");
  });
  it("英語の条件にも日本語と英語の表示名がある", () => {
    for (const c of engine.parse("draw cards")) expect(c.en && c.label).toBeTruthy();
  });
  it("日本語の検索は英語の解析に入らない", () => {
    expect(kinds("エネ加速できる炎のカード")).not.toContain("text");
  });
});

describe.skipIf(!data.meta)("英語で実際の使われ方を探す", () => {
  it("「mega lucario ex deck」「pairs with miraidon ex」「popular supporters」", () => {
    expect(engine.parse("mega lucario ex deck")[0].kind).toBe("deck");
    expect(engine.search("pairs with miraidon ex", 5).map((h) => h.card.id)).toContain("a1-098");
    const hits = engine.search("popular supporters", 20);
    expect(hits.every((h) => h.card.kind === "supporter")).toBe(true);
  });
});

describe("雑なローマ字で日本語を探す", () => {
  const first = (q: string) => engine.search(q, 5)[0]?.card.nameJa;
  it("カード名（漢字はよみで）: hakase・dakurai・monomane", () => {
    expect(first("hakase")).toBe("博士の研究");
    expect(first("dakurai")).toMatch(/^ダークライ/);
    expect(first("monomane")).toBe("モノマネむすめ");
  });
  it("書き方の揺れ: shi/si・chu/tyu・のばす音・小さいっ・区切り", () => {
    expect(first("pikatyu")).toMatch(/^ピカチュウ/);
    expect(first("myuutsuu")).toMatch(/ミュウツー/);
    expect(first("supi-da")).toBe("スピーダー");
    expect(first("monomane musume")).toBe("モノマネむすめ");
  });
  it("表現辞書もローマ字で: kaifuku → HP回復、ene kasoku → エネ加速", () => {
    expect(engine.parse("kaifuku").map((c) => c.id)).toContain("tag:heal.hp");
    expect(engine.parse("ene kasoku").map((c) => c.id)).toContain("tag:energy.accel");
  });
  it("1文字のタイプ（p＝超）を読み、psychic をサポート「サイキッカー」と取り違えない", () => {
    const ids_ = (q: string) => engine.parse(q).map((c) => c.id);
    expect(ids_("p energy")).toEqual(ids_("psychic energy"));
    expect(ids_("p energy")).toContain("type:psychic");
    expect(ids_("psychic energy")).not.toContain("name:psychic");
    expect(ids_("psychic type")).toEqual(["type:psychic"]);
    expect(ids_("2p")).toEqual(["cost:psychic2"]);
    expect(ids_("2 psychic attack")).toContain("cost:psychic2");
    expect(ids_("weak to p")).toEqual(["weakness:psychic"]);
    expect(ids_("r type")).toEqual(["type:fire"]);
    expect(ids_("mewtwo p")).not.toContain("name:psychic");
    // 「p」だけは名前を打っている途中かもしれないので広げない
    expect(ids_("p")).toEqual([]);
    expect(ids_("超エネ")).toEqual(["type:psychic"]);
    expect(engine.explain("超エネ").unread).toEqual([]);
  });
  it("ワザの名前で探すと、そのワザを名指ししているトレーナーズも出る（りゅうせいぐん → シャガ）", () => {
    for (const q of ["りゅうせいぐん", "draco meteor"]) {
      const hit = ids(q);
      expect(hit).toEqual(expect.arrayContaining(["a1-185", "pa-064", "pb-083", "b4-151"]));
    }
    expect(ids("サイコキネシス")).toContain("b4-150"); // サイキッカー
  });
  it("カード名で探すと、そのカードを効果文で名指ししているカードも後ろに出る（イワーク → タケシ）", () => {
    const top = engine.search("イワーク").map((h) => h.card);
    expect(top.at(-1)!.nameJa).toBe("タケシ");
    expect(top.slice(0, -1).every((c) => c.nameJa === "イワーク")).toBe(true);
    expect(engine.search("onix").map((h) => h.card.nameJa)).toContain("タケシ");
    expect(engine.search("アルセウスex").map((h) => h.card.nameJa)).toContain("マスキッパ");
    expect(engine.search("ガブリアス").map((h) => h.card.nameJa)).toContain("シロナ");
  });
  it("psychic だけなら、サイキッカーを先頭に超タイプのカードを出す", () => {
    const hits = engine.search("psychic", Infinity);
    expect(hits[0].card.id).toBe("b4-150");
    expect(hits.length).toBeGreaterThan(100);
    expect(hits.slice(1).every((h) => h.card.type === "psychic" || h.card.type2 === "psychic" || h.card.typeRefs.includes("psychic"))).toBe(true);
  });
  it("英語の検索はそのまま", () => {
    expect(engine.parse("fire energy acceleration").map((c) => c.id)).toEqual(expect.arrayContaining(["type:fire", "tag:energy.accel"]));
  });
});

describe("検索欄の下の例", () => {
  it("どの例も、読めない言葉が残らず1枚以上当たる", () => {
    const bad: string[] = [];
    for (const q of [...EXAMPLES_JA.talk, ...EXAMPLES_JA.basic, ...EXAMPLES_EN.talk, ...EXAMPLES_EN.basic]) {
      const { conds, unread } = engine.explain(q);
      if (unread.length || !engine.run(conds).length) bad.push(`${q} ${JSON.stringify(unread)}`);
    }
    expect(bad).toEqual([]);
  });
  it("同じ例が重ならず、決まった数だけ選ぶ", () => {
    const xs = pickExamples("ja");
    expect(xs).toHaveLength(12);
    expect(new Set(xs).size).toBe(12);
    expect(new Set([...EXAMPLES_JA.talk, ...EXAMPLES_JA.basic]).size).toBe(EXAMPLES_JA.talk.length + EXAMPLES_JA.basic.length);
    expect(new Set([...EXAMPLES_EN.talk, ...EXAMPLES_EN.basic]).size).toBe(EXAMPLES_EN.talk.length + EXAMPLES_EN.basic.length);
  });
});

describe("「〇〇と相性がいい」「〇〇デッキ」はどのカードでも使える", () => {
  const names = [...new Set(data.cards.map((c) => c.nameJa))];
  const namesEn = [...new Set(data.cards.map((c) => c.nameEn))];
  // 全部だと時間がかかるので、7枚に1枚（名前に記号・かっこ・英字があるものは全部）
  const pick = <T,>(xs: T[], odd: (x: T) => boolean) => xs.filter((x, i) => i % 7 === 0 || odd(x));
  const ok = (q: string) => {
    const e = engine.explain(q);
    return !e.unread.length && engine.run(e.conds).length > 0 && e.conds.some((c) => c.kind === "partner" || c.kind === "deck") ? "" : q;
  };
  it("日本語", () => {
    const bad = pick(names, (n) => /[^ぁ-んァ-ヶー一-龯]/.test(n)).flatMap((n) => [ok(`${n}と相性がいいカード`), ok(`${n}デッキ`)]).filter(Boolean);
    expect(bad).toEqual([]);
  });
  it("英語", () => {
    const bad = pick(namesEn, (n) => /[^a-z ]/i.test(n)).flatMap((n) => [ok(`pairs with ${n}`), ok(`${n} deck`)]).filter(Boolean);
    expect(bad).toEqual([]);
  });
  it("大会のデッキタイプに無いカードは、そのカードを先頭に、大会のおすすめ上位のデッキでよく一緒に使われる順に並べる", () => {
    const hits = engine.search("ナッシーexデッキ");
    expect(engine.parse("ナッシーexデッキ")[0].label).toContain("大会のおすすめ上位");
    expect(hits[0].card.nameJa).toBe("ナッシーex");
    expect(hits.slice(0, 8).map((h) => h.card.nameJa)).toContain("タマタマ");
    // 採用率の高い順（主役のあと）
    const rates = hits.slice(1).map((h) => Number(h.note?.match(/\d+/)?.[0] ?? 0));
    expect(rates).toEqual([...rates].sort((a, b) => b - a));
    // 大会のデータが無いカードは、進化ラインと相性のいいカードで
    const none = data.cards.find((c) => c.kind === "pokemon" && !data.deckCore?.[c.id] && c.evolvesTo.length && !/（/.test(c.nameJa) && !data.cards.some((o) => o !== c && o.nameJa === c.nameJa));
    if (none) expect(engine.parse(`${none.nameJa}デッキ`)[0].label).toContain("進化ライン");
    // 長い名前を優先（ヒスイゾロアークex を ゾロアークex のデッキにしない）
    expect(engine.parse("ヒスイゾロアークexデッキ")[0].label).toContain("ヒスイゾロアークex");
    // 姿違いのカードは、かっこを外した名前でも（イエッサンex → イエッサンex（メス）、オドリドリ → 4つの姿すべて）
    expect(engine.parse("イエッサンexと相性がいい")[0].kind).toBe("partner");
    expect(engine.search("イエッサンexと相性がいい").length).toBeGreaterThan(5);
    expect(engine.search("イエッサンexデッキ")[0].card.nameJa).toBe("イエッサンex（メス）");
    expect(engine.parse("オドリドリと相性がいい")[0].label).toBe("「オドリドリ」と相性がいい");
    expect(engine.search("イエッサンex").map((h) => h.card.nameJa)).toContain("イエッサンex（メス）");
    expect(engine.search("castform deck").length).toBeGreaterThan(3);
    // どのデッキにも入る定番のカードは、大会でよく使われるカード
    expect(engine.search("博士の研究と相性がいい").length).toBeGreaterThan(10);
  });
});

describe("言い回し", () => {
  const ids_ = (q: string) => engine.parse(q).map((c) => c.id);
  it("毎ターン・しながら・HPが高い／低い・2進化のサポート・山札から進化・入れ替えできるグッズ", () => {
    expect(engine.explain("毎ターン使える特性").unread).toEqual([]);
    expect(engine.explain("回復しながら攻撃").unread).toEqual([]);
    expect(ids_("回復しながら攻撃").some((id) => id.startsWith("tag:heal"))).toBe(true);
    expect(ids_("HPが高いたね")).toEqual(expect.arrayContaining(["hp:ge130", "stage:basic"]));
    expect(ids_("HPが低いポケモン")).toContain("hp:le60");
    expect(engine.search("2進化のサポート").length).toBeGreaterThan(0);
    expect(ids_("山札から進化")).toContain("tag:field.evolve");
    expect(engine.search("入れ替えできるグッズ").map((h) => h.card.nameJa)).toContain("むしよけスプレー");
  });
  it("英語: reduce damage taken / stop abilities / tool that adds hp / non-ex / return to hand / high hp", () => {
    for (const q of ["reduce damage taken", "stop abilities", "tool that adds hp", "non-ex pokemon", "return pokemon to hand", "high hp basic"]) expect(engine.explain(q).unread, q).toEqual([]);
    expect(ids_("non-ex pokemon")).toContain("rule:not_ex");
    expect(ids_("stop abilities")).toContain("tag:disrupt.lock.ability");
    expect(ids_("tool that adds hp")).toContain("tag:defense.hp_up");
  });
});

describe("検索ワードの集計から（10/7）", () => {
  const first = (q: string) => engine.search(q).map((h) => h.card.nameJa);
  it("打ちかけ・省いた名前", () => {
    for (const [q, name] of [["げっこう", "ゲッコウガ"], ["タケル", "タケルライコ"], ["ボール", "モンスターボール"], ["博士", "博士の研究"], ["にじいろ", "にじいろの洞窟"], ["ぎがいあす", "ギガイアスex"], ["professor", "博士の研究"], ["monster ball", "モンスターボール"]] as const) {
      expect(engine.explain(q).unread, q).toEqual([]);
      expect(first(q), q).toContain(name);
    }
    expect(first("りゅうせい サポート")).toEqual(["シャガ"]);
  });
  it("相性・デッキの言い方", () => {
    for (const q of ["サーナイトexと相性がいい", "イエッサンex 相性がいい", "イエッサンex相性がいい", "リザードンex 相方"]) expect(engine.parse(q).map((c) => c.kind), q).toEqual(["partner"]);
    const d = engine.parse("カイリュー タケルライコ デッキ");
    expect(d).toHaveLength(1);
    expect(d[0].label).toContain("カイリュー＆タケルライコ");
  });
  it("付与・眠・goods", () => {
    expect(engine.explain("どく付与").unread).toEqual([]);
    expect(engine.parse("眠").map((c) => c.id)).toEqual(["tag:status.sleep"]);
    expect(engine.parse("husigi goods").map((c) => c.kind)).toContain("cardKind");
  });
});

describe("反動・動けなくなる", () => {
  const ids_ = (q: string) => engine.parse(q).map((c) => c.id);
  it("ワザを使うと次の番に動けなくなる（ワザが使えない・自分がねむる）", () => {
    for (const q of ["動けなくなる", "次のターン動けない", "わざを使うと次のターン動けなくなる", "技を使うと次のターン技が使えなくなる", "反動で動けない", "同じワザを連続で使えない", "次のターン同じ技が使えない", "can't move next turn"]) {
      expect(engine.explain(q).unread, q).toEqual([]);
      expect(ids_(q), q).toContain("tag:drawback.cant_attack");
    }
    // 「反動」だけなら、自分へのダメージも動けなくなるものも
    expect(ids_("反動")).toEqual(expect.arrayContaining(["tag:damage.self", "tag:drawback.cant_attack"]));
    expect(ids_("反動ダメージ")).toEqual(["tag:damage.self"]);
    // 「相手を動けなくする」は相手の側
    expect(ids_("相手を動けなくする")).toEqual(expect.arrayContaining(["tag:disrupt.lock.attack", "tag:status.paralysis"]));
    expect(ids_("相手を動けなくする")).not.toContain("tag:drawback.cant_attack");
  });
});

describe("特殊な効果（効果文の洗い出しから）", () => {
  const tagOf = (q: string) => engine.parse(q).filter((c) => c.kind === "tag").map((c) => c.id);
  it("えんまく・ドわすれ・使うたびに強くなる・もうどく・状態異常を選ぶ・2つのタイプ・進化前のワザ・オモテの数だけ", () => {
    const cases: [string, string, string][] = [
      ["えんまく", "tag:disrupt.lock.attack.coin", "マタドガス"],
      ["相手のワザを失敗させる", "tag:disrupt.lock.attack.coin", "ライボルト"],
      ["ドわすれ", "tag:disrupt.lock.attack.one", "ヌオー"],
      ["使うたびに強くなる", "tag:damage.boost.stack", "メガクチートex"],
      ["もうどく", "tag:status.poison.strong", "ドクロッグ"],
      ["ランダムな状態異常", "tag:status_choice", "アローラベトベトンex"],
      ["2つのタイプ", "tag:passive.dual_type", "れんげきウーラオス"],
      ["進化前のワザを使える", "tag:field.copy", "セレビィ"],
      ["オモテの数だけダメージ", "tag:coin.multi", "カイロス"],
      ["smokescreen", "tag:disrupt.lock.attack.coin", "マタドガス"],
      ["badly poisoned", "tag:status.poison.strong", "ドヒドイデ"],
    ];
    for (const [q, tag, card] of cases) {
      expect(engine.explain(q).unread, q).toEqual([]);
      expect(tagOf(q), q).toContain(tag);
      expect(engine.search(q, Infinity).map((h) => h.card.nameJa), q).toContain(card);
    }
  });
  it("分類の名前（条件の札に出る名前）をそのまま打っても読める", () => {
    for (const t of data.tags.filter((t) => t.parent && !/[・（(]/.test(t.ja))) {
      const ids = engine.parse(t.ja).map((c) => c.id);
      expect(ids.some((id) => id === `tag:${t.id}` || id.startsWith(`tag:${t.id}.`)), t.ja).toBe(true);
    }
  });
});

describe("検索レポート（10/9）から", () => {
  const top = (q: string, n = 3) => engine.search(q, Infinity).slice(0, n).map((h) => h.card.nameJa);
  it("HP最大・火力最大 → その順に並べる", () => {
    for (const q of ["HP最大のポケモン", "HPが一番高い", "いちばんHPが高いポケモン", "HP", "highest hp"]) {
      expect(engine.explain(q).unread, q).toEqual([]);
      const hits = engine.search(q, Infinity);
      expect(hits.length, q).toBeGreaterThan(100);
      expect(hits[0].card.hp, q).toBe(Math.max(...data.cards.map((c) => c.hp ?? 0)));
    }
    const low = engine.search("HPが低い順", 1)[0].card.hp!;
    expect(low).toBe(Math.min(...data.cards.filter((c) => c.hp).map((c) => c.hp!)));
    const fire = engine.search("HPが最大の炎ポケモン", Infinity);
    expect(fire.slice(0, 5).every((h) => h.card.type === "fire")).toBe(true);
    for (const q of ["火力最大", "一番強いワザ", "strongest attack"])
      expect(engine.search(q, 1)[0].card.sortDamage, q).toBe(Math.max(...data.cards.map((c) => c.sortDamage)));
  });
  it("打ちまちがい・ひらがな・あだ名", () => {
    expect(engine.parse("次の晩技が使えない").map((c) => c.id)).toContain("tag:drawback.cant_attack");
    expect(engine.parse("つぎのばんわざ").map((c) => c.id)).toContain("tag:drawback.cant_attack");
    expect(engine.parse("1しんか").map((c) => c.id)).toEqual(["stage:stage1"]);
    expect(top("腹バリー", 1)).toEqual(["ハラバリー"]);
    expect(engine.parse("ちょう").map((c) => c.id)).toEqual(["type:psychic"]);
    expect(engine.parse("メガシンカ").map((c) => c.id)).toEqual(["rule:mega_ex"]);
  });
  it("打ちかけのワザ名・相手の山札", () => {
    expect(top("きらめくお", 1)).toEqual(["メレシー"]);
    expect(engine.explain("きらめくお").unread).toEqual([]);
    expect(engine.explain("相手の山札 さぽーろ").unread).toEqual([]);
    expect(engine.parse("相手の山札をトラッシュ").map((c) => c.id)).toEqual(["tag:disrupt.deck"]);
    expect(engine.parse("ほのおの").map((c) => c.id)).toEqual(["type:fire"]);
  });
});

describe("2文字のカード名", () => {
  it("「パモ」「ハラ」「ネモ」など、名前まるごとで探すと、そのカードが先頭", () => {
    const short = [...new Set(data.cards.map((c) => c.nameJa.replace(/（[^）]*）/g, "")).filter((n) => [...n].length === 2))];
    expect(short).toContain("パモ");
    for (const n of short) {
      const hits = engine.search(n, Infinity);
      expect(engine.explain(n).unread, n).toEqual([]);
      expect(hits[0]?.card.nameJa.replace(/（[^）]*）/g, ""), n).toBe(n);
    }
    expect(engine.parse("パモット")[0].label).toBe("名前「パモット＆パーモット」");
  });
});

describe("英語圏の対戦用語・略語・あだ名", () => {
  const ids = (q: string) => engine.parse(q).map((c) => c.id);
  it("用語・略語が条件として読める", () => {
    const cases: [string, string][] = [
      ["fire accel", "tag:energy.accel"],
      ["gust", "tag:disrupt.switch_opp"],
      ["para", "tag:status.paralysis"],
      ["psn", "tag:status.poison"],
      ["supps", "kind:supporter"],
      ["s1", "stage:stage1"],
      ["s2 ex", "stage:stage2"],
      ["evo", "stage:evolved"],
      ["1 prizer", "rule:not_ex"],
      ["2 prizer", "rule:any_ex"],
      ["meta", "meta"],
      ["tier 1", "meta"],
      ["big basics", "hp:ge130"],
      ["pivot", "retreat:le1"],
      ["aggro", "costTotal:le2"],
      ["donk", "costTotal:le1"],
      ["2e 100 dmg", "costTotal:le2"],
      ["chip dmg", "tag:damage.direct"],
      ["elec ex", "type:lightning"],
    ];
    for (const [q, id] of cases) {
      expect(engine.explain(q).unread, q).toEqual([]);
      expect(ids(q), q).toContain(id);
    }
  });
  it("カードのあだ名・くっつけ書き", () => {
    const top = (q: string) => engine.search(q, Infinity).map((h) => h.card.nameEn);
    expect(top("zard")).toContain("Charizard ex");
    expect(top("gardy")).toContain("Gardevoir");
    expect(top("pokeball")[0]).toBe("Poké Ball");
    expect(top("xspeed")[0]).toBe("X Speed");
    expect(top("prof research")[0]).toBe("Professor's Research");
    expect(engine.parse("zard ex deck").some((c) => c.kind === "deck" || c.kind === "partner")).toBe(true);
    // あだ名にしない: 名前をそのまま打ったとき
    expect(top("aggron")[0]).toBe("Aggron");
    expect(top("accelgor")[0]).toBe("Accelgor");
  });
});

describe("辞書の言葉を含むカード名（「フィールド」→ フィールドブロアー）", () => {
  const ids = (q: string) => engine.search(q, Infinity).map((h) => h.card.nameJa);
  it("辞書の意味に加えて、その言葉を名前に含むカードを先頭に出す", () => {
    const r = ids("フィールド");
    expect(r[0]).toBe("フィールドブロアー");
    expect(r).toContain("トレーニングエリア"); // スタジアムも出る
    expect(engine.search("field", 1)[0].card.nameEn).toBe("Field Blower");
    expect(ids("ギギギア")[0]).toBe("ギギギアル");
    expect(ids("ハリテ")).toContain("ハリテヤマ");
    expect(ids("いにしえの闘技")[0]).toBe("いにしえの闘技場");
  });
  it("辞書の言葉1つで探すと、その言葉を名前に含むカードがすべて出る（日本語・英語の辞書のすべての言葉）", () => {
    const bad: string[] = [];
    // 日本語は、伸ばす音・小さい字も区別して比べる（「ツール」はツルの名前ではない）
    const strict = (x: string) => x.normalize("NFKC").toLowerCase().replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/\s+/g, "");
    const cardNames = data.cards.map((c) => ({ c, ja: strict(c.nameJa), en: enKey(c.nameEn) }));
    for (const w of new Set([...data.lexicon, ...(data.lexiconEn ?? [])].map((e) => e.expr))) {
      const ja = strict(w);
      const en = enKey(w).trim();
      const isEn = /^[a-z0-9 ]+$/.test(en);
      if (isEn ? en.length < 3 : ja.length < 2) continue;
      const re = new RegExp(`(?<![a-z0-9])${en.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
      const named = cardNames.filter((x) => (isEn ? re.test(x.en) : x.ja.includes(ja))).map((x) => x.c);
      const names = new Set(named.map((c) => c.nameEn));
      if (!names.size || names.size > 60) continue;
      const hits = new Set(engine.search(w, Infinity).map((h) => h.card.id));
      if (named.some((c) => !hits.has(c.id))) bad.push(w);
    }
    expect(bad).toEqual([]);
  }, 120000);
  it("カード名を頭から打っている途中（3文字〜）でも、そのカードが出る", () => {
    const bad: string[] = [];
    const check = (names: string[], min: number, key: "nameJa" | "nameEn") => {
      for (const name of names) {
        const chars = [...name];
        for (let k = min; k < chars.length; k++) {
          const q = chars.slice(0, k).join("");
          if (!engine.search(q, Infinity).some((h) => h.card[key] === name)) bad.push(`${q} → ${name}`);
        }
      }
    };
    check([...new Set(data.cards.map((c) => c.nameJa))], 3, "nameJa");
    check([...new Set(data.cards.map((c) => c.nameEn))].filter((_, i) => i % 3 === 0), 4, "nameEn");
    expect(bad).toEqual([]);
  }, 120000);
});

// 実装前のカード（data/upcoming.yaml）。実装されると無くなるので、あるときだけ確かめる
describe("実装前のカード・デュアルタイプ", () => {
  const upcoming = data.cards.filter((c) => c.upcoming);
  const dual = data.cards.filter((c) => c.type2);
  const TYPE_WORD: Record<string, string> = { water: "水", darkness: "悪", psychic: "超", fighting: "闘", fire: "炎", grass: "草", lightning: "雷", metal: "鋼", dragon: "ドラゴン" };
  it.runIf(dual.length > 0)("デュアルタイプは、どちらのタイプで探しても出る", () => {
    for (const c of dual) {
      for (const t of [c.type!, c.type2!]) expect(engine.search(`${TYPE_WORD[t]}タイプのポケモン`, 5000).map((h) => h.card.id)).toContain(c.id);
    }
  });
  it.runIf(upcoming.length > 0)("名前で探せる", () => {
    for (const c of upcoming) expect(engine.search(c.nameJa, 999).map((h) => h.card.id)).toContain(c.id);
  });
  it.runIf(upcoming.length > 0)("ふつうのカードの「相性のいいカード」には出ない", () => {
    const synergy = createSynergy(data);
    const up = new Set(upcoming.map((c) => c.id));
    for (const c of data.cards.filter((c) => !c.upcoming && c.evolvesTo.some((id) => up.has(id)))) {
      expect(synergy.partners(c).some((p) => up.has(p.card.id))).toBe(false);
    }
  });
});

describe("効果も入れた最大ダメージ（並べ替え・条件の絞り込み）", () => {
  const byId = new Map(data.cards.map((c) => [c.id, c]));
  const sd = (id: string) => byId.get(id)!.sortDamage;
  it("効果文で与えるダメージ・コインの回数・条件付きの追加・上限の無いもの", () => {
    expect(sd("b3-023")).toBe(160); // メガバクーダex: ランダムに選ばれたポケモンに160
    expect(engine.search("150ダメージ以上", 999).map((h) => h.card.id)).toContain("b3-023"); // 条件の絞り込みにも効く
    expect(engine.search("アグロ", 999).map((h) => h.card.id)).not.toContain("a1a-003"); // アグロはワザに書かれた数字だけ
    expect(sd("a1a-003")).toBeGreaterThan(250); // セレビィex: エネの数ぶんコイン（上限なし。同じ数なら上に）
    expect(sd("a1-056")).toBe(160); // カメックスex: 100 + 追加60
    const ironMoth = data.cards.find((c) => c.attacks.some((a) => /If all of them are heads, this attack does 120 more/.test(a.textEn ?? "")))!;
    expect(ironMoth.sortDamage).toBe(130); // オモテの数で分かれる追加は、どれか1つ（足さない）
  });
  it("「ダメージの高い順」は効果のダメージでも並ぶ", () => {
    const top = engine.search("ダメージの高い順", 40).map((h) => h.card.id);
    expect(top).toContain("a1a-003"); // セレビィex
    const dragonite = data.cards.find((c) => c.nameEn === "Mega Dragonite ex");
    if (dragonite) expect(top).toContain(dragonite.id);
  });
});

describe("最新のカード", () => {
  // 実装予定のカードを除いたデータ（全部実装されたあと）での「最新のカード」
  const released = { ...data, cards: data.cards.filter((c) => !c.upcoming) };
  const e2 = createEngine(released, {});
  it("実装予定のカード（次の新パック）があるあいだは、それと、いま配っているプロモだけ", () => {
    const up = data.cards.filter((c) => c.upcoming);
    if (!up.length) return;
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const ev = data.cards.filter((c) => c.prints.some((p) => p.id === c.id && p.from && p.until && p.from <= today && today <= p.until));
    expect(new Set(engine.search("最新のカード", 9999).map((h) => h.card.id))).toEqual(new Set([...up, ...ev].map((c) => c.id)));
    expect(engine.explain("最新のカード").conds.map((c) => c.label)).toEqual(["最新のカード"]);
  });
  it("配布イベントのプロモ（ウィンターホリデーなど）でも、前からあるカードの絵違いは出さない", () => {
    const deli = data.cards.find((c) => c.prints.some((p) => p.id === "pc-012"))!;
    const p = deli.prints.find((p) => p.id === "pc-012")!;
    expect(p.how).toMatch(/ウィンターホリデー/);
    expect([p.from, p.until]).toEqual(["2026-11-26", "2026-12-26"]);
    expect(p.imageJa).toMatch(/^cards-ja\/manual\/pc-012\.webp\?v=/);
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const hits = engine.search("最新のカード", 9999);
    expect(hits.some((h) => h.card.id === deli.id)).toBe(false);
    expect(hits.some((h) => h.print?.startsWith("pc-"))).toBe(false);
  });
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const active = (c: (typeof data.cards)[number]) => c.prints.some((p) => p.id === c.id && p.from && p.until && p.from <= today && today <= p.until);
  it("実装予定が無ければ、いちばん新しいパックと、それ以降に出たスペシャルパック、いま配っているプロモだけ（前からあるプロモは入れない）", () => {
    const setDate = new Map(released.sets.map((s) => [s.code, s.released]));
    const big = released.sets.filter((s) => !/^p/.test(s.code) && s.released && released.cards.filter((c) => c.sets.includes(s.code)).length >= 50);
    const from = big.map((s) => s.released).sort().pop()!;
    const isNew = (code: string) => !/^p[a-z]$/.test(code) && (setDate.get(code) || "0") >= from;
    // 新しいパックのカードと、新しいパックにふつうのレアリティ（◇）で再録された前からあるカード
    const expected = released.cards.filter((c) => isNew(c.id.slice(0, c.id.lastIndexOf("-"))) || c.prints.some((p) => isNew(p.set) && /^◊+$/.test(p.rarity)) || active(c));
    const hits = e2.search("最新のカード", 9999);
    expect(new Set(hits.map((h) => h.card.id))).toEqual(new Set(expected.map((c) => c.id)));
    const older = big.filter((s) => s.released < from).pop()!;
    expect(hits.some((h) => h.card.sets.length === 1 && h.card.sets[0] === older.code)).toBe(false);
    expect(hits.some((h) => h.card.id === "pc-002")).toBe(false); // メガミュウツーYex（前からあるプロモC）
  });
  it("絵違いが増えただけの前からあるカード（ホエルオーexなど）は出さない。◇で再録されたもの（フォッコ）は新しい絵柄で、新しいカードと一緒に", () => {
    const hits = e2.search("最新のカード", 9999);
    for (const id of ["b4-037", "b4-055", "c1-005"]) expect(hits.some((h) => h.card.id === id)).toBe(false);
    const i = hits.findIndex((h) => h.card.id === "sp1-017");
    expect(hits[i].print).toBe("c2-012");
    expect(hits.slice(0, i + 1).every((h) => h.card.id === "sp1-017" || h.card.sets.includes("c2"))).toBe(true);
    // ほかの検索ではふつうの絵柄
    expect(e2.search("フォッコ", 9999).find((h) => h.card.id === "sp1-017")?.print).toBeUndefined();
  });
  it("ほかの条件と組み合わせられる・英語でも", () => {
    expect(engine.explain("新弾の炎ポケモン").conds.map((c) => c.id)).toEqual(expect.arrayContaining(["latest", "type:fire"]));
    expect(engine.explain("newest cards").conds.map((c) => c.id)).toEqual(["latest"]);
  });
});

describe("検索ログから: パック名・打ちまちがいの名前・言い回し", () => {
  const names = (q: string) => [...new Set(engine.search(q, 999).map((h) => h.card.nameJa))];
  it("パック名で、そのパックのカード（ひらがな・英語・ほかの条件と一緒でも）", () => {
    const a1 = data.cards.filter((c) => c.prints.some((p) => p.set === "a1")).length;
    expect(engine.search("最強の遺伝子", 9999).length).toBe(a1);
    expect(engine.explain("genetic apex cards").conds.map((c) => c.id)).toEqual(["set:a1"]);
    const fire = engine.search("最強の遺伝子 炎", 9999);
    expect(fire.length).toBeGreaterThan(0);
    expect(fire.every((h) => h.card.prints.some((p) => p.set === "a1"))).toBe(true);
    expect(fire.filter((h) => h.card.type === "fire").length).toBeGreaterThan(fire.length / 2);
  });
  it("濁点のつけわすれ・1文字の打ちまちがい・she のローマ字でも名前が当たる", () => {
    expect(names("くらじお")).toEqual(["グラジオ"]);
    expect(names("しざりざー")).toEqual(["シザリガー"]);
    expect(names("syeimi")).toContain("シェイミ");
    expect(engine.search("こわる", 50).length).toBe(0); // 短い言葉は、ほかの名前に寄せない
  });
  it("「火力」「攻撃力」だけ → ダメージの大きい順、「団」だけ → ロケット団、「fire acce」→ 炎のエネ加速", () => {
    expect(engine.explain("攻撃力").conds.map((c) => c.id)).toEqual(["sort:damage"]);
    expect(engine.explain("火力").conds.map((c) => c.id)).toEqual(["sort:damage"]);
    expect(engine.explain("団").conds.map((c) => c.id)).toEqual(["group:team_rocket"]);
    expect(engine.explain("fire acce").conds.map((c) => c.id)).toEqual(expect.arrayContaining(["type:fire", "tag:energy.accel"]));
    expect(engine.explain("エネルギー 種類 強くなる").conds.map((c) => c.id)).toContain("tag:cond.energy.self");
    expect(engine.explain("雷エネ１ 残り無").conds.map((c) => c.id)).toContain("costTyped");
  });
});

describe("新カードのタグ（効果文を公式の画像で確かめて直したもの）", () => {
  const tagsOf = (id: string) => effectsOf(data.cards.find((c) => c.id === id)!).flatMap((e) => e.tags);
  it("相手をねむり・手札を山札にもどさせる・次の番ダメージが下がる", () => {
    expect(tagsOf("c1-051")).toContain("status.sleep"); // プリン「じゅくすいソング」
    expect(tagsOf("c1-012")).toContain("disrupt.hand.shuffle"); // モロバレル「おどろかす」
    expect(tagsOf("a3a-041")).toContain("disrupt.hand.shuffle"); // ワルビアル「ひっこぬきファング」（2文にまたがる判定で当たっていなかった）
    expect(tagsOf("c1-062")).toContain("drawback.weaker"); // デオキシス「サイコブースト」
    expect(engine.search("相手を眠らせる", 9999).map((h) => h.card.id)).toContain("c1-051");
  });
  it("グッズを持ってくる効果を、ポケモンを持ってくる効果にしない", () => {
    expect(tagsOf("c1-129")).not.toContain("draw.search_pokemon"); // フレンドリィショップのお兄さん
    expect(tagsOf("b4-002")).toContain("draw.search_pokemon"); // カラサリス（ポケモンの中から）
  });
});

describe("ワザに要るエネを2つ以上（1つのワザで両方使う）", () => {
  const ok = (q: string, a: string, b: string) => {
    const hits = engine.search(q, 9999);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.card.attacks.some((x) => (x.cost[a as "psychic"] ?? 0) > 0 && (x.cost[b as "psychic"] ?? 0) > 0))).toBe(true);
    return hits.length;
  };
  it("「無色わざ 超わざ」「無色エネと超エネを使うワザ」「超と無色のワザ」は同じ", () => {
    const n = ok("無色わざ　超わざ", "colorless", "psychic");
    expect(ok("無色エネと超エネを使うワザ", "colorless", "psychic")).toBe(n);
    expect(ok("超と無色のワザ", "colorless", "psychic")).toBe(n);
    ok("炎わざ 水わざ", "fire", "water");
  });
  it("「無色わざ」だけなら、今までどおり無色エネだけで使えるワザ", () => {
    expect(engine.explain("無色わざ").conds.map((c) => c.id)).toEqual(["costTyped"]);
  });
});

describe("使えるタイミングが決まった特性", () => {
  const ids = (q: string) => engine.search(q, 9999).map((h) => h.card.id);
  it("進化したとき・場に出したときに使える特性", () => {
    const evo = ids("進化時のみ使える特性");
    expect(evo).toContain("c1-041"); // ゲコガシラ「でたとこぶんしん」（this card と書かれていても）
    expect(evo).toContain("a3b-034"); // ニンフィアex
    expect(ids("場に出た時のみ使える特性")).toContain("b3a-019"); // ミライドンex
    expect(engine.explain("when it evolves").conds.map((c) => c.id)).toEqual(["tag:trigger.evolve"]);
  });
  it("「2進化 特性」は 2進化＋特性（進化したときの特性にしない）", () => {
    expect(engine.explain("2進化 特性").conds.map((c) => c.id)).not.toContain("tag:trigger.evolve");
    expect(engine.explain("進化 特性").conds.map((c) => c.id)).not.toContain("tag:trigger.evolve");
  });
});

describe("検索ログから（11月）", () => {
  it("読める条件が無い言葉で全カードを出さない（名前にその言葉を含むカード、無ければ0件）", () => {
    expect(engine.search("コトハ", 9999).length).toBe(0);
    const e = engine.search("エ", 9999);
    expect(e.length).toBeGreaterThan(0);
    expect(e.length).toBeLessThan(data.cards.length);
    expect(e.every((h) => /[エえ]/.test(h.card.nameJa))).toBe(true);
  });
  it("英語のパック名の打ちかけ（Fanta → Fantastical Parade）", () => {
    expect(engine.explain("Fanta").conds.map((c) => c.id)).toEqual(["set:b2"]);
  });
  it("「ポケモンをトラッシュ」→ 自分のベンチ（ポケモン）をトラッシュ。「ポケモンをトラッシュから」は回収のまま", () => {
    expect(engine.explain("ポケモンをトラッシュ").conds.map((c) => c.id)).toContain("tag:drawback.discard_bench");
    expect(engine.explain("ポケモンをトラッシュから手札に戻せるカード").conds.map((c) => c.id)).not.toContain("tag:drawback.discard_bench");
  });
});

describe("銀海の伝説（実装済み）", () => {
  it("実装済みのカードとして入り、「最新のカード」に出る", () => {
    const c2 = data.cards.filter((c) => c.prints.some((p) => p.set === "c2"));
    expect(c2.filter((c) => c.id.startsWith("c2-")).length).toBe(87);
    expect(c2.every((c) => !c.upcoming)).toBe(true);
    expect(data.cards.some((c) => /^c2-x/.test(c.id))).toBe(false); // 番号未定の仮IDは無くなった
    const hits = engine.search("最新のカード", 9999);
    expect(new Set(hits.filter((h) => h.card.sets.includes("c2")).map((h) => h.card.id))).toEqual(new Set([...c2.filter((c) => c.id.startsWith("c2-")).map((c) => c.id), "sp1-017"]));
    // 新しいパックが先頭、いま配っているプロモはその後ろ
    const lastC2 = hits.findLastIndex((h) => h.card.sets.includes("c2"));
    expect(hits.slice(lastC2 + 1).every((h) => !h.card.sets.includes("c2"))).toBe(true);
    expect(lastC2).toBe(hits.filter((h) => h.card.sets.includes("c2")).length - 1);
    expect(engine.explain("銀海の伝説").conds.map((c) => c.id)).toEqual(["set:c2"]);
    expect(engine.search("ルギアex", 50).some((h) => h.card.id === "c2-079")).toBe(true);
  });
  it("既存カードの再録（ホエルオーex・ロトムex・アローラナッシーex・フォッコ）は、元のカードの新しい絵柄", () => {
    for (const [print, of] of [["c2-128", "b4-037"], ["c2-129", "b4-055"], ["c2-127", "c1-005"], ["c2-012", "sp1-017"]]) {
      expect(data.cards.find((c) => c.id === of)!.prints.some((p) => p.id === print)).toBe(true);
    }
  });
  it("はじまりのパートナーにもあったフォッコは、画像もサムネイルも銀海の伝説（◇）の絵柄", () => {
    const fennekin = data.cards.find((c) => c.id === "sp1-017")!;
    const c2 = fennekin.prints.find((p) => p.id === "c2-012")!;
    expect(fennekin.imageJa?.split("?")[0]).toBe(c2.imageJa?.split("?")[0]);
    expect(fennekin.imageJa).not.toMatch(/sp1-017/);
  });
  it("最新のカード（図鑑順）で、フォッコは銀海の伝説の収録番号（012）の位置", () => {
    const hits = sortHits(engine.search("最新のカード", 9999), "order", false);
    const i = hits.findIndex((h) => h.card.id === "sp1-017");
    expect(hits[i - 1].card.id).toBe("c2-011");
    expect(hits[i + 1].card.id).toBe("c2-013");
  });
  it("基本の絵柄に日本語の画像が無くても、アートレアの日本語画像は使わない（キレイハナ・ドラパルト）", () => {
    for (const [id, alt] of [["c2-003", "c2-089"], ["c2-075", "c2-097"]]) {
      const c = data.cards.find((c) => c.id === id)!;
      expect(c.imageJa).not.toContain(alt);
      expect(c.imageJa?.split("?")[0]).toBe(c.prints[0].imageJa?.split("?")[0]);
    }
  });
  it("パックの日本語名（Game8 に無いスペシャルパック・プロモCも）", () => {
    const ja = new Map(data.sets.map((s) => [s.code, s.nameJa]));
    expect([ja.get("c2"), ja.get("sp1"), ja.get("pc")]).toEqual(["銀海の伝説", "はじまりのパートナー", "プロモ-C"]);
  });
  it("先行公開の日本語（公式の発表画像）を引き継ぐ", () => {
    const lugia = data.cards.find((c) => c.id === "c2-079")!;
    expect(lugia.nameJa).toBe("ルギアex");
    expect(lugia.attacks[1].nameJa).toBe("わだつみのあらし");
    expect(lugia.prints[0].imageJa).toMatch(/^cards-ja\/manual\/c2-079\.webp/);
  });
});
