// 相性のいいカード（シナジー）判定。
// 各カードの「場に作るもの（供給）」と「何があると強いか（要求）」を突き合わせる。供給には「誰に効くか」
// （自分自身だけ・名指し・タイプ・進化段階・グループ・進化元のHP・エネのタイプ）が付いていて、相手がそれを満たすときだけ結ぶ。
// 例: そうじゅくエキス（草の進化補助）↔ 草の進化ポケモンだけ／コイキング（自分を進化させる）↔ ギャラドスだけ
//     アカギ（ダメージを受けた相手のベンチを呼び出す）↔ ベンチ狙撃・全体攻撃
// これに加えて、実際の使われ方からも結ぶ:
//   ・攻略記事で紹介されている定番の組み合わせ（data/combos.yaml）
//   ・大会で勝ち越したデッキに一緒に入っていることが多い組（data/meta/meta.json。どのデッキにも入る定番どうしは除いてある）
import type { AppArchetype, AppCard, AppCombo, AppData, EnergyType, HelpTarget, Selector } from "./types.ts";
import { STAGE_JA, TYPE_EN, TYPE_JA, typesOf } from "./types.ts";
import { namedTypes } from "./card-text.ts";

// 供給の種類ごとの説明（相手のカードが「供給する側」「要求する側」のときのラベル）
const SUPPLY: Record<string, { give: string; need: string; giveEn: string; needEn: string }> = {
  "supply.trash.energy": { give: "トラッシュにエネを送れる", need: "トラッシュのエネを使う", giveEn: "Can send Energy to the discard pile", needEn: "Uses Energy in the discard pile" },
  "supply.trash.fill": { give: "トラッシュを増やせる", need: "トラッシュの枚数で強くなる", giveEn: "Can fill the discard pile", needEn: "Stronger with more cards in the discard pile" },
  "supply.bench.fill": { give: "ベンチを埋められる", need: "ベンチの数で強くなる", giveEn: "Can fill the Bench", needEn: "Stronger with more Benched Pokémon" },
  "supply.energy.many": { give: "エネを増やせる", need: "自分のエネが多いほど強くなる", giveEn: "Can add Energy", needEn: "Stronger with more of your own Energy" },
  "supply.damage.self": { give: "自分のポケモンにダメージを乗せる", need: "自分のダメージで強くなる", giveEn: "Puts damage on your own Pokémon", needEn: "Stronger when damaged" },
  "supply.status": { give: "状態異常にできる", need: "相手が状態異常だと強くなる", giveEn: "Inflicts Special Conditions", needEn: "Stronger vs. Special Conditions" },
  "supply.status.poison": { give: "どくにできる", need: "相手がどくだと強くなる", giveEn: "Can Poison", needEn: "Stronger vs. Poisoned" },
  "supply.status.burn": { give: "やけどにできる", need: "相手がやけどだと強くなる", giveEn: "Can Burn", needEn: "Stronger vs. Burned" },
  "supply.status.paralysis": { give: "マヒにできる", need: "相手がマヒだと強くなる", giveEn: "Can Paralyze", needEn: "Stronger vs. Paralyzed" },
  "supply.status.sleep": { give: "ねむりにできる", need: "相手がねむりだと強くなる", giveEn: "Can put to Sleep", needEn: "Stronger vs. Asleep" },
  "supply.status.confusion": { give: "こんらんにできる", need: "相手がこんらんだと強くなる", giveEn: "Can Confuse", needEn: "Stronger vs. Confused" },
  "supply.retreat.help": { give: "にげる・入れ替えを助ける", need: "にげるエネが重い", giveEn: "Helps retreat / switch", needEn: "Heavy Retreat Cost" },
  "supply.evolve.help": { give: "進化を早められる", need: "進化ポケモン", giveEn: "Speeds up evolution", needEn: "Evolution Pokémon" },
  "supply.opp.bench_damage": { give: "相手のベンチにダメージを与える", need: "ダメージを受けた相手のベンチを狙う", giveEn: "Damages the opponent's Bench", needEn: "Targets damaged Benched Pokémon" },
  "supply.energy.fix": { give: "エネ事故を減らせる", need: "複数タイプのエネが要る", giveEn: "Reduces Energy misses", needEn: "Needs multiple Energy types" },
  "supply.energy.bank": { give: "場にエネをためられる", need: "場のエネを集められる", giveEn: "Stores Energy on the field", needEn: "Gathers Energy from the field" },
  "supply.coin.control": { give: "コインをやり直せる", need: "コインを投げる", giveEn: "Can redo coin flips", needEn: "Flips coins" },
  "supply.opp.stuck": { give: "相手をバトル場から逃げられなくする", need: "逃げられない相手に効く", giveEn: "Stops the opponent from retreating", needEn: "Works on an opponent that can't retreat" },
  "supply.search.pokemon": { give: "山札から手札に持ってこられる", need: "山札から持ってこられる", giveEn: "Fetches it from the deck", needEn: "Can be fetched from the deck" },
};
// 結びつきの強さ（既定は1）。場にためたエネと集めるカードは、組み合わせ前提の強いシナジー
const WEIGHT: Record<string, number> = { "supply.opp.stuck": 1.5, "supply.energy.bank": 2, "supply.energy.fix": 1.5, "supply.trash.energy": 1.5, "supply.search.pokemon": 1.5 };
// 毎ターン使える供給（特性・スタジアム・どうぐ）は、1回きりのワザより少し重く見る
const weightOf = (s: string, sels: Selector[], receiver?: AppCard, supplier?: AppCard) =>
  (WEIGHT[s] ?? 1) +
  // 状態異常の数で強くなるカードには、重ねられる どく・やけど にできるカードを先に
  (s === "supply.status" && receiver?.tags.includes("cond.status.count") && supplier && (supplier.supplies["supply.status.poison"] || supplier.supplies["supply.status.burn"]) ? 0.8 : 0) +
  (sels.some((x) => x.repeat) ? 0.5 : 0) +
  // どのタイプのエネでもトラッシュに送れて、どのタイプでも使える組み合わせ
  (s === "supply.trash.energy" && sels.some((x) => !x.etypes?.length) && receiver && !receiver.requires[s]?.etypes?.length ? 0.5 : 0);

/**
 * エネの基本ルール: 要求が無色なら、どのタイプのエネでも払える。要求が特定のタイプなら、そのタイプのエネでしか払えない
 * （無色エネや、タイプの分からないエネでは代われない）
 */
export const canPay = (supplied: readonly EnergyType[] | undefined, need: EnergyType) => need === "colorless" || !!supplied?.includes(need);

// 状態異常（5種類だけ）。どく・やけどは重なる、ねむり・マヒ・こんらんは互いに上書きする
const STATUS_KINDS = ["poison", "burn", "sleep", "paralysis", "confusion"] as const;
type StatusKind = (typeof STATUS_KINDS)[number];
const STACKING = new Set<StatusKind>(["poison", "burn"]);
const STATUS_JA: Record<StatusKind, string> = { poison: "どく", burn: "やけど", sleep: "ねむり", paralysis: "マヒ", confusion: "こんらん" };
const STATUS_EN: Record<StatusKind, string> = { poison: "Poison", burn: "Burn", sleep: "Sleep", paralysis: "Paralysis", confusion: "Confusion" };
const statusKinds = (c: AppCard): StatusKind[] => STATUS_KINDS.filter((k) => c.supplies[`supply.status.${k}`]);
/** 重ねてかけられる組（別の種類で、片方が どく・やけど）。無ければ undefined */
function stackPair(a: StatusKind[], b: StatusKind[]): [StatusKind, StatusKind] | undefined {
  let best: [StatusKind, StatusKind] | undefined;
  for (const p of a)
    for (const q of b) {
      if (p === q || (!STACKING.has(p) && !STACKING.has(q))) continue;
      const pair = STATUS_KINDS.indexOf(p) < STATUS_KINDS.indexOf(q) ? ([p, q] as [StatusKind, StatusKind]) : ([q, p] as [StatusKind, StatusKind]);
      if (pair[0] === "poison" && pair[1] === "burn") return pair; // いちばん強い組
      best ??= pair;
    }
  return best;
}

/** 足止め（にげる封じ）とエネ破壊・入れ替えの組は、どのデッキにも入るトレーナーズ（ナツメ・アカギなど）を先に、ポケモンは控えめに */
const stuckFactor = (s: string, partner: AppCard) => (s === "supply.opp.stuck" && partner.kind === "pokemon" ? 0.55 : 1);

/** 山札からポケモンを持ってくる効果のうち、対象が絞られているもの（モンスターボールのように何でも持ってくるものは結ばない） */
const specificSearch = (sel: Selector) =>
  sel.hpMax !== undefined || !!sel.rules?.length || !!sel.groups?.length || !!sel.ids?.length || !!sel.stages?.includes("stage2");

export interface Partner {
  card: AppCard;
  score: number;
  reasons: string[];
  reasonsEn: string[]; // reasons と同じ並びの英語
}

export function createSynergy(data: AppData) {
  const byId = new Map(data.cards.map((c) => [c.id, c]));
  const nameOf = (id: string) => byId.get(id)?.nameEn;
  const heavyOf = (c: AppCard) =>
    c.kind === "pokemon" && c.type ? c.attacks.some((a) => a.costTotal >= 3 && (a.cost[c.type!] ?? 0) >= 2) : false;
  // 自分から進化するカード（進化先・その先）
  const descendants = (c: AppCard): Set<string> => {
    const out = new Set<string>();
    const walk = (x: AppCard) => {
      for (const id of x.evolvesTo) {
        if (out.has(id)) continue;
        out.add(id);
        const n = byId.get(id);
        if (n) walk(n);
      }
    };
    walk(c);
    return out;
  };

  /** ワザのコストに出てくるタイプ（無色以外） */
  const costTypeCache = new Map<string, EnergyType[]>();
  const costTypes = (c: AppCard): EnergyType[] => {
    let r = costTypeCache.get(c.id);
    if (!r) {
      r = [...new Set(c.attacks.flatMap((a) => (Object.keys(a.cost) as EnergyType[]).filter((t) => t !== "colorless" && (a.cost[t] ?? 0) > 0)))];
      costTypeCache.set(c.id, r);
    }
    return r;
  };

  // タイプの食い違い: 片方の効果文がタイプを名指ししている（「[W] Energy を付ける」「[N] Pokémon に」など）のに、
  // もう片方のタイプにもワザのコストにもそのタイプが無ければ、効果の上では結ばない（無色のポケモンはどのタイプでも使える）
  const namedCache = new Map<string, EnergyType[]>();
  const named = (c: AppCard) => namedCache.get(c.id) ?? namedCache.set(c.id, namedTypes(c)).get(c.id)!;
  const ownTypes = (c: AppCard): EnergyType[] | undefined =>
    c.kind !== "pokemon" || !c.type || c.type === "colorless" ? undefined : [...typesOf(c), ...costTypes(c)];
  // 「場に〇〇がいるときにしか使えない」カード（スイレン・ネズなど）は、名指しの相手以外とは効果から結ばない
  const onlyWith = (a: AppCard, b: AppCard) =>
    a.tags.includes("cond.bench.specific") && a.tags.includes("drawback.condition") && a.refs.length > 0 && !a.refs.some((id) => id === b.id || byId.get(id)?.nameEn === b.nameEn);
  // 場にエネを出すカードが出すエネのタイプ
  const suppliedTypes = (c: AppCard) => [...new Set(["supply.energy.many", "supply.energy.bank"].flatMap((k) => (c.supplies[k] ?? []).flatMap((x) => x.etypes ?? [])))];
  /**
   * ポケモンどうしのワザのエネの色の合い方（効果から読んだ相性に掛ける）。
   *   要るタイプが1つでも同じ・どちらかが無色だけで使える → 1
   *   重ならず、合わせて2色 → 0.5、合わせて3色以上（フライゴンex 草闘 ＋ 雷のストリンダーex など）→ 0.3
   */
  const energyFit = (a: AppCard, b: AppCard) => {
    if (a.kind !== "pokemon" || b.kind !== "pokemon") return 1;
    const ta = costTypes(a), tb = costTypes(b);
    if (!ta.length || !tb.length || ta.some((t) => tb.includes(t))) return 1;
    return new Set([...ta, ...tb]).size >= 3 ? 0.3 : 0.5;
  };
  const typeFits = (x: AppCard, y: AppCard) => {
    for (const [a, b] of [[x, y], [y, x]] as const) {
      const n = named(a);
      const own = ownTypes(b);
      if (!n.length || !own || own.some((t) => n.includes(t))) continue;
      // 名指しが無色なら、どのタイプのエネを出すカードでも払える（逆に、タイプ指定は無色エネでは払えない）
      if (n.includes("colorless") && suppliedTypes(b).some((t) => t !== "colorless")) continue;
      return false;
    }
    return true;
  };

  const LETTER: Record<string, EnergyType> = { G: "grass", R: "fire", W: "water", L: "lightning", P: "psychic", F: "fighting", D: "darkness", M: "metal", N: "dragon", C: "colorless" };
  /** 自分のベンチの、そのタイプのポケモンの数で強くなるなら、そのタイプ（「for each of your Benched [L] Pokémon」） */
  const benchType = (c: AppCard): EnergyType | undefined => {
    for (const e of [c.ability, ...c.attacks, c.text]) {
      const m = e?.textEn?.match(/for each of your Benched \[\s*([A-Z])\s*\] Pokémon/);
      if (m) return LETTER[m[1]];
    }
    return undefined;
  };
  /** supplier の供給 s（効く相手 sel）が receiver に届くか */
  function reaches(sel: Selector, supplier: AppCard, receiver: AppCard, s: string): boolean {
    if (receiver.id === supplier.id || receiver.nameEn === supplier.nameEn) return false;
    if (sel.self) return s === "supply.evolve.help" ? descendants(supplier).has(receiver.id) : false;
    if (sel.ids?.length) {
      const names = new Set(sel.ids.map(nameOf));
      if (!sel.ids.includes(receiver.id) && !names.has(receiver.nameEn)) return false;
    }
    if (sel.types?.length && !typesOf(receiver).some((t) => sel.types!.includes(t))) return false;
    if (sel.stages?.length && !(receiver.stage && sel.stages.includes(receiver.stage))) return false;
    if (sel.groups?.length && !sel.groups.some((g) => receiver.groups.includes(g))) return false;
    if (sel.kinds?.length && !sel.kinds.includes(receiver.kind === "pokemon" ? "pokemon" : "trainer")) return false;
    if (sel.preHpMax !== undefined && !receiver.evolvesFrom.some((id) => (byId.get(id)?.hp ?? 999) <= sel.preHpMax!)) return false;
    if (sel.hpMax !== undefined && !(receiver.hp !== undefined && receiver.hp <= sel.hpMax)) return false;
    if (sel.rules?.length && !sel.rules.includes(receiver.rule)) return false;
    // 自分のベンチの「〇タイプのポケモン」の数で強くなるカード（ピカチュウex）には、そのタイプのポケモンをベンチに出せるカードだけ
    // （ムックル「ムックルをベンチに出す」は、雷ポケモンを数えるピカチュウexには効かない。何でも出せるミツハニーは結ぶ）
    if (s === "supply.bench.fill") {
      const t = benchType(receiver);
      // ベンチに出すポケモンの名前（「Put 1 random Starly」「cards from among Silcoon and Cascoon」）。自分と同じ名前は refs に入らないので文から読む
      const m = [supplier.ability, ...supplier.attacks, supplier.text].map((e) => e?.textEn?.match(/[Pp]ut \d+ random (?:cards from among )?(.+?) from your deck onto your Bench/)?.[1]).find(Boolean);
      const put = m ? m.split(/,? (?:and|or) |, /).flatMap((n) => data.cards.filter((c) => c.nameEn === n.trim())) : [];
      if (t && put.length && !put.some((c) => typesOf(c).includes(t))) return false;
    }
    // 山札からポケモンを持ってくる効果は、対象が絞られているもの（HP50以下のたね・メガシンカex・2進化・ロケット団など）だけ結ぶ
    if (s === "supply.search.pokemon" && !specificSearch(sel)) return false;
    // エネのタイプの照合は canPay（無色の要求は他のタイプで代われる／タイプ指定の要求は無色では代われない）
    //   受け手がタイプを指定している（メガルカリオex「extra [F] Energy」、フレイムパッチ「[R] Energy」）→ その要求を払えるか
    //   指定が無いエネ加速 → 受け手のワザのコストのタイプを払えるか（無色だけのワザなら、どのタイプのエネでもよい）
    // トラッシュに送るカードと、トラッシュで数えるカードの種類が合うか（サポートを数えるシャンデラに、どうぐやポケモンを送っても強くならない）
    if (s === "supply.trash.fill") {
      const need = receiver.requires[s] ?? {};
      const give = sel.trash ?? ["any"];
      const wantKinds = need.trash ?? ["any"];
      // ポケモンのどうぐはグッズとは別の種類（グッズを数えるロトムexに、どうぐを捨てても強くならない）
      const kindOk = give.includes("any") || wantKinds.includes("any") || give.some((g) => wantKinds.includes(g));
      if (!kindOk) return false;
      // ポケモンを数える・送る同士なら、タイプも合うか（超ポケモンを数えるハカドッグに、水ポケモンを送っても強くならない）
      if (!give.includes("any") && give.includes("pokemon") && wantKinds.includes("pokemon") && need.trashTypes?.length && sel.trashTypes?.length && !sel.trashTypes.some((t) => need.trashTypes!.includes(t))) return false;
      return true;
    }
    const want = receiver.requires[s]?.etypes;
    if (want?.length) {
      if (!want.some((w) => canPay(sel.etypes, w))) return false;
    } else if (s === "supply.energy.many" && sel.etypes?.length) {
      const typed = costTypes(receiver);
      if (typed.length && !typed.some((t) => canPay(sel.etypes, t))) return false;
    }
    return true;
  }

  /**
   * トラッシュのエネを使うカード（user）が、トラッシュにエネを送るカード（giver）にエネを付けられるか。
   * ハクリュー（ドラゴンにだけ）・ルザミーネ（ウルトラビーストにだけ）・オーリム博士（古代にだけ）は、
   * 付ける相手が決まっているので、それ以外のポケモン（ルギアex など）がエネを送っても、そのポケモン自身は助からない。
   * 付けるのでなく、トラッシュのエネを数えて強くなるカードなどは、誰が送っても助かる
   */
  const trashBack = (user: AppCard, giver: AppCard): { ok: boolean; to?: [string, string] } => {
    const sels = user.supplies["supply.energy.many"] ?? [];
    if (!sels.length) return { ok: true };
    if (sels.some((sel) => !sel.self && reaches(sel, user, giver, "supply.energy.many"))) return { ok: true };
    const sel = sels[0];
    if (sel.self) return { ok: false, to: ["自分", "itself"] };
    const g = sel.groups?.[0];
    if (g && GROUP_REF[g]) return { ok: false, to: GROUP_REF[g] };
    const t = sel.types?.[0];
    if (t) return { ok: false, to: [`${TYPE_JA[t]}ポケモン`, `${TYPE_EN[t]} Pokémon`] };
    const names = [...new Set((sel.ids ?? []).map((id) => byId.get(id)).filter((c): c is AppCard => !!c))];
    if (names.length) return { ok: false, to: [[...new Set(names.map((c) => c.nameJa))].slice(0, 2).join("・"), [...new Set(names.map((c) => c.nameEn))].slice(0, 2).join(", ")] };
    return { ok: false };
  };
  /** トラッシュのエネを使う相手が、送った側には付けられないときは弱く結ぶ */
  const TRASH_ELSEWHERE = 0.25;

  // 要求・供給ごとに、それを持つカードの一覧
  const requirers = new Map<string, AppCard[]>();
  const suppliers = new Map<string, AppCard[]>();
  for (const c of data.cards) {
    for (const r of Object.keys(c.requires)) (requirers.get(r) ?? requirers.set(r, []).get(r)!).push(c);
    for (const s of Object.keys(c.supplies)) (suppliers.get(s) ?? suppliers.set(s, []).get(s)!).push(c);
  }
  // そのカードが支えるポケモン（供給が届く相手）。広すぎるもの（何にでも届く）は比べても意味がないので除く
  const receiverCache = new Map<string, Set<string>>();
  function receiversOf(c: AppCard): Set<string> {
    let r = receiverCache.get(c.id);
    if (r) return r;
    r = new Set<string>();
    for (const [s, sels] of Object.entries(c.supplies)) {
      const set = new Set<string>();
      for (const y of requirers.get(s) ?? []) if (sels.some((sel) => reaches(sel, c, y, s)) && (s !== "supply.trash.energy" || trashBack(y, c).ok)) set.add(y.id);
      if (s === "supply.energy.many") for (const y of data.cards) if (y.kind === "pokemon" && sels.some((sel) => !sel.self && (sel.types?.length || sel.ids?.length) && reaches(sel, c, y, s))) set.add(y.id);
      if (set.size <= 150) for (const id of set) r.add(id);
    }
    receiverCache.set(c.id, r);
    return r;
  }
  const supporters = data.cards.filter((c) => Object.keys(c.supplies).length);

  // トレーナーズが効く相手（data/trainer-synergy.yaml）: トレーナーズ → 相手、相手 → トレーナーズ
  const helpMatch = (t: HelpTarget, c: AppCard): boolean => {
    if (t.kinds?.length ? !t.kinds.includes(c.kind as never) : c.kind !== "pokemon") return false;
    if (t.types?.length && !(c.type && t.types.includes(c.type))) return false;
    if (t.stages?.length && !(c.stage && t.stages.includes(c.stage))) return false;
    if (t.groups?.length && !t.groups.some((g) => c.groups.includes(g))) return false;
    if (t.rules?.length && !t.rules.includes(c.rule)) return false;
    if (t.notRules?.length && t.notRules.includes(c.rule)) return false;
    if (t.retreatMin !== undefined && (c.retreat ?? 0) < t.retreatMin) return false;
    if (t.attacks?.length && !c.attacks.some((a) => a.nameEn && t.attacks!.includes(a.nameEn))) return false;
    if (t.cost && !c.attacks.some((a) => (a.cost[t.cost!.type] ?? 0) >= t.cost!.min)) return false;
    if (t.multiType && !c.attacks.some((a) => Object.keys(a.cost).filter((k) => k !== "colorless").length >= 2)) return false;
    if (t.tags?.length && !c.tags.some((x) => t.tags!.some((g) => x === g || x.startsWith(g + ".")))) return false;
    return true;
  };
  const helpsBy = new Map<string, { other: string; label: string; labelEn: string; weight: number }[]>();
  for (const h of data.helps ?? []) {
    for (const c of data.cards) {
      if (c.id === h.card || !helpMatch(h.to, c)) continue;
      (helpsBy.get(h.card) ?? helpsBy.set(h.card, []).get(h.card)!).push({ other: c.id, label: h.label, labelEn: h.labelEn, weight: h.weight });
      (helpsBy.get(c.id) ?? helpsBy.set(c.id, []).get(c.id)!).push({ other: h.card, label: h.label, labelEn: h.labelEn, weight: h.weight });
    }
  }

  // 攻略記事の組み合わせ・大会で一緒に使われる組（カードごと）
  const combosOf = new Map<string, AppCombo[]>();
  for (const cb of data.combos ?? []) for (const id of new Set(cb.cards)) (combosOf.get(id) ?? combosOf.set(id, []).get(id)!).push(cb);
  const coUsed = new Map<string, { other: string; n: number; rate: number }[]>(); // rate: このカードを使うデッキのうち、相手も入っている割合
  for (const [a, b, n, ra, rb] of data.meta?.pairs ?? []) {
    (coUsed.get(a) ?? coUsed.set(a, []).get(a)!).push({ other: b, n, rate: ra });
    (coUsed.get(b) ?? coUsed.set(b, []).get(b)!).push({ other: a, n, rate: rb });
  }
  // カードごとの、よく入っているデッキタイプ
  const archOf = new Map<string, { arch: AppArchetype; rate: number }[]>();
  for (const arch of data.meta?.archetypes ?? []) for (const c of arch.cards) (archOf.get(c.id) ?? archOf.set(c.id, []).get(c.id)!).push({ arch, rate: c.rate });
  for (const l of archOf.values()) l.sort((x, y) => y.rate * y.arch.share - x.rate * x.arch.share);
  /** 2枚とも半分以上のデッキに入っているデッキタイプ（いちばん使われているもの） */
  const sharedArch = (a: string, b: string) =>
    (archOf.get(a) ?? []).filter((x) => x.rate >= 0.5).map((x) => x.arch).find((arch) => arch.cards.some((c) => c.id === b && c.rate >= 0.5));
  /**
   * a を使うデッキのうち、b も入っている割合。大会の組のデータがあればそれ、無ければ（使われる数が少ないカード）
   * a の入るデッキタイプでの b の採用率を、デッキタイプの多さと a の採用率で重みづけして見積もる。分からなければ undefined
   */
  const withRate = (a: string, b: string): number | undefined => {
    const pair = coUsed.get(a)?.find((u) => u.other === b);
    if (pair) return pair.rate;
    let sum = 0, hit = 0;
    for (const { arch, rate } of archOf.get(a) ?? []) {
      const w = arch.share * rate;
      sum += w;
      hit += w * (arch.cards.find((c) => c.id === b)?.rate ?? 0);
    }
    return sum > 0 ? hit / sum : undefined;
  };
  /** この割合以上なら、特定のデッキだけの組ではなく、ほとんどのデッキで一緒に使う組（理由にデッキ名を出さない） */
  const ALWAYS_TOGETHER = 0.8;
  /** 大会で一緒に入る割合（画面に出す % の数字）がこれ以下の組は、相性の良いカードに出さない */
  const CO_USE_MIN_PCT = 15;
  // 大会で一緒に使われる組の強さ。一緒に入る割合の2乗にして、割合が下がるほど急に弱くする
  //   （100% → 3.5、80% → 2.2、60% → 1.3、40% → 0.56、20% → 0.14）。
  //   どのデッキにも入る定番（モノマネむすめ・アカギ・ナツメ・スピーダーなど）は少し下げる
  const coUseScore = (id: string, rate: number) => {
    const global = data.meta?.usage[id] ?? 0;
    return 3.5 * rate * rate * (global >= 0.6 ? 0.55 : global >= 0.25 ? 0.7 : 1);
  };
  // 状態異常にできるカード
  const statusSuppliers = data.cards.filter((c) => STATUS_KINDS.some((k) => c.supplies[`supply.status.${k}`]));
  const accelSels = (c: AppCard) => (c.supplies["supply.energy.many"] ?? []).filter((s) => !s.self);

  // 名前指定の理由の書き方
  const jaNameOf = new Map(data.cards.map((c) => [c.nameEn, c.nameJa]));
  const jaAttackOf = new Map(data.cards.flatMap((c) => c.attacks.filter((a) => a.nameEn && a.nameJa).map((a) => [a.nameEn!, a.nameJa!] as [string, string])));
  const GROUP_REF: Record<string, [string, string]> = {
    mega_ex: ["メガシンカex", "Mega Evolution ex"],
    team_rocket: ["「ロケット団」のポケモン", "“Team Rocket” Pokémon"],
    ultra_beast: ["ウルトラビースト", "Ultra Beasts"],
    ancient: ["古代のポケモン", "Ancient Pokémon"],
    future: ["未来のポケモン", "Future Pokémon"],
  };
  /** 名前指定の理由。how が無いのは名前そのもので指しているとき。dir: names＝x が c を指す／named＝c が x を指す */
  function refReason(how: string | undefined, c: AppCard, dir: "names" | "named"): [string, string] {
    if (!how) return dir === "names" ? [`効果で「${c.nameJa}」を名指し`, `Its effect names ${c.nameEn}`] : ["効果でこのカードを名指し", "Its effect names this card"];
    const [kind, arg] = [how.split(":")[0], how.slice(how.indexOf(":") + 1)];
    let what: [string, string];
    if (kind === "evolves") what = [`「${jaNameOf.get(arg) ?? arg}」から進化するポケモン`, `Pokémon that evolve from ${arg}`];
    else if (kind === "attack") what = [`ワザ「${jaAttackOf.get(arg) ?? arg}」を持つポケモン`, `Pokémon with the ${arg} attack`];
    else what = GROUP_REF[kind] ?? [kind, kind];
    return [`効果で${what[0]}を指定`, `Its effect targets ${what[1]}`];
  }

  function partners(x: AppCard, limit = 30): Partner[] {
    const out = new Map<string, Partner>();
    // 進化ラインのカード（進化元・進化先・同じ名前）は「進化ライン」に出すので、相性のいいカードには出さない
    const line = x.kind === "pokemon" || x.kind === "fossil" ? lineNames(x) : new Set([x.nameEn]);
    const push = (card: AppCard, score: number, reason: string, reasonEn: string) => {
      // 実装前のカードは、ふつうのカードの相手には出さない（まだデッキに入れられない）
      if (card.id === x.id || line.has(card.nameEn) || (card.upcoming && !x.upcoming)) return;
      const p = out.get(card.id) ?? out.set(card.id, { card, score: 0, reasons: [], reasonsEn: [] }).get(card.id)!;
      p.score += score;
      // 「定番コンボ（…）」は記事ごとに出さず、1つだけ
      const dupCombo = reason.startsWith("定番コンボ") && p.reasons.some((r) => r.startsWith("定番コンボ"));
      if (!dupCombo && !p.reasons.includes(reason)) {
        p.reasons.push(reason);
        p.reasonsEn.push(reasonEn);
      }
    };
    // 効果から読んだ結びつき（供給と要求・場にためたエネ・エネ加速など）は、タイプが食い違えば結ばない。
    // ポケモンどうしは、ワザに要るエネの色も見る（同じデッキに入れるとエネが混ざる）
    const pushRule = (card: AppCard, score: number, reason: string, reasonEn: string) => {
      if (typeFits(x, card) && !onlyWith(x, card) && !onlyWith(card, x)) push(card, score * energyFit(x, card), reason, reasonEn);
    };
    // 攻略記事で紹介されている組み合わせ（いちばん強く結ぶ）
    // 同じ組を複数の記事が紹介していても、2つ目からは少しだけ足す（記事の数だけで順位が決まらないように）
    // 次の組は、記事で紹介したデッキだけの組み合わせではないので、デッキ名は出さない:
    //   ・どのデッキにも入る定番（大会での採用率80%以上: 博士の研究・モノマネむすめ・モンスターボール・アカギ）との組
    //   ・このカードを使うデッキのほとんど（80%以上）に相手も入っている組（リザードンex とフレイムパッチ）
    const comboSeen = new Set<string>();
    const staple = (id: string) => (data.meta?.usage[id] ?? 0) >= ALWAYS_TOGETHER;
    for (const cb of combosOf.get(x.id) ?? []) {
      for (const id of cb.cards) {
        const c = byId.get(id);
        if (!c) continue;
        const general = staple(x.id) || staple(id) || (withRate(x.id, id) ?? 0) >= ALWAYS_TOGETHER;
        push(c, comboSeen.has(id) ? 1 : 4, general ? "定番コンボ" : `定番コンボ（${cb.deck}）`, general ? "Known combo" : `Known combo (${cb.deckEn})`);
        comboSeen.add(id);
      }
    }
    // 大会で一緒に使われる組。相手が入っている割合が高いほど強く結ぶ。
    // 一緒に入る割合が 15% 以下なら相性とはみなさない（同じデッキタイプの中心どうしは除く）
    for (const u of coUsed.get(x.id) ?? []) {
      const c = byId.get(u.other);
      if (!c) continue;
      // ほとんど（80%以上）のデッキで一緒なら、デッキタイプ名ではなく割合を出す（そのデッキタイプだけの組ではない）
      const arch = u.rate >= ALWAYS_TOGETHER ? undefined : sharedArch(x.id, c.id);
      if (!arch && Math.round(u.rate * 100) <= CO_USE_MIN_PCT) continue;
      push(
        c,
        coUseScore(c.id, u.rate),
        arch ? `大会で一緒に採用（${arch.nameJa}）` : `大会で一緒に採用（${Math.round(u.rate * 100)}%）`,
        arch ? `Played together in tournaments (${arch.nameEn})` : `Played together in tournaments (${Math.round(u.rate * 100)}%)`,
      );
    }

    // トレーナーズの効果が効く相手
    for (const h of helpsBy.get(x.id) ?? []) {
      const c = byId.get(h.other);
      if (c) push(c, h.weight, h.label, h.labelEn);
    }

    // 名前指定。理由には、どう指しているか（名前・メガシンカex・ロケット団・〇〇から進化・ワザの名前）を書く
    for (const id of x.refs) {
      const c = byId.get(id);
      if (c) push(c, 3, ...refReason(x.refHow?.[id], c, "names"));
    }
    for (const c of data.cards) if (c.refs.includes(x.id)) push(c, 3, ...refReason(c.refHow?.[x.id], c, "named"));

    // 供給 → 要求（x が相手を助ける）
    for (const [s, sels] of Object.entries(x.supplies)) {
      for (const y of requirers.get(s) ?? []) {
        const ok = sels.filter((sel) => reaches(sel, x, y, s));
        if (!ok.length) continue;
        const back = s === "supply.trash.energy" ? trashBack(y, x) : { ok: true };
        if (back.ok) pushRule(y, weightOf(s, ok, y, x) * stuckFactor(s, y), SUPPLY[s]?.need ?? s, SUPPLY[s]?.needEn ?? s);
        else pushRule(y, weightOf(s, ok, y, x) * TRASH_ELSEWHERE, back.to ? `トラッシュのエネを${back.to[0]}に付ける` : SUPPLY[s].need, back.to ? `Attaches discarded Energy to ${back.to[1]}` : SUPPLY[s].needEn);
      }
    }
    // 要求 ← 供給（相手が x を助ける）
    for (const r of Object.keys(x.requires)) {
      for (const y of suppliers.get(r) ?? []) {
        const ok = y.supplies[r].filter((sel) => reaches(sel, y, x, r));
        if (!ok.length) continue;
        const back = r === "supply.trash.energy" ? trashBack(x, y) : { ok: true };
        pushRule(y, weightOf(r, ok, x, y) * stuckFactor(r, y) * (back.ok ? 1 : TRASH_ELSEWHERE), SUPPLY[r]?.give ?? r, SUPPLY[r]?.giveEn ?? r);
      }
    }

    // 場にためたエネ（レアコイルのボルトチャージなど）は、同じタイプのポケモンと、無色エネを多く使うワザでも生きる
    const usesType = (c: AppCard, t: string) => c.kind === "pokemon" && c.type === t && c.attacks.some((a) => (a.cost[c.type!] ?? 0) > 0);
    // （ためたエネは、ためたポケモンに付いたまま。集めるカード（場のエネを集められる）が無いと、無色のワザを使うほかのポケモンには回らないので、
    //   「無色エネを多く使う」だけでは結ばない）
    const bankOf = (c: AppCard) => c.supplies["supply.energy.bank"]?.[0]?.etypes ?? [];
    for (const t of bankOf(x)) {
      for (const c of data.cards) {
        if (usesType(c, t)) pushRule(c, 0.6, `${TYPE_JA[t]}タイプ（ためた${TYPE_JA[t]}エネを使える）`, `${TYPE_EN[t]} type (uses the stored ${TYPE_EN[t]} Energy)`);
      }
    }
    for (const b of suppliers.get("supply.energy.bank") ?? []) {
      const ts = bankOf(b);
      if (x.type && ts.includes(x.type) && usesType(x, x.type)) pushRule(b, 0.6, `${TYPE_JA[x.type]}エネを場にためられる`, `Stores ${TYPE_EN[x.type]} Energy on the field`);
    }

    // 状態異常の重ねがけ: どく・やけどは重なり、ねむり・マヒ・こんらんは上書きされる（同時に最大3つ）。
    // 重なる組（どく＋やけど、どく・やけど＋ねむり・マヒ・こんらんのどれか）を結ぶ。上書きされる組は結ばない
    const sx = statusKinds(x);
    if (sx.length) {
      for (const y of statusSuppliers) {
        if (y.id === x.id) continue;
        const pair = stackPair(sx, statusKinds(y));
        if (!pair) continue;
        // ポケモンどうしは同じタイプのときだけ（同じデッキに入りやすい組）
        if (x.kind === "pokemon" && y.kind === "pokemon" && x.type !== y.type && x.type !== "colorless" && y.type !== "colorless") continue;
        const strong = pair.includes("poison") && pair.includes("burn");
        pushRule(
          y,
          strong ? 0.8 : 0.5,
          `${STATUS_JA[pair[0]]}と${STATUS_JA[pair[1]]}は重ねてかけられる`,
          `${STATUS_EN[pair[0]]} and ${STATUS_EN[pair[1]]} stack`,
        );
      }
    }

    // 相性のいい相手が多く重なる2枚（例: にじいろの洞窟もハクリューも、ドラゴンポケモンと相性がいい）。
    //   強さ = 重なる相手の入れやすさ × 2枚そろえる手間
    //     重なる相手: サポート・グッズなどのトレーナーズ 1 ／ たね 0.7 ／ 1進化 0.45 ／ 2進化 0.3（の平均）
    //     2枚の手間（たね0・1進化1・2進化2・トレーナーズ0 の合計）: 0 → 1、1 → 0.85、2 → 0.65、3 → 0.45、4 → 0.3
    //       （たね同士は入れやすい、たねと2進化はまあまあ、2進化同士はかなり入れにくい）
    // 理由には、重なる相手が何か（多くが同じタイプ・同じ進化段階ならそれ、そうでなければ入れやすいものから名前を2つまで）を書く
    const ease = (c: AppCard) => (c.kind !== "pokemon" ? 1 : c.stage === "stage2" ? 0.3 : c.stage === "stage1" ? 0.45 : 0.7);
    const burden = (c: AppCard) => (c.kind !== "pokemon" ? 0 : c.stage === "stage2" ? 2 : c.stage === "stage1" ? 1 : 0);
    const BURDEN = [1, 0.85, 0.65, 0.45, 0.3];
    const commonGroup = (cs: AppCard[]): [string, string] => {
      const most = <K extends string>(key: (c: AppCard) => K | undefined) => {
        const n = new Map<K, number>();
        for (const c of cs) {
          const k = key(c);
          if (k) n.set(k, (n.get(k) ?? 0) + 1);
        }
        const top = [...n].sort((a, b) => b[1] - a[1])[0];
        return top && top[1] >= cs.length * 0.7 ? top[0] : undefined;
      };
      const t = most((c) => (c.type && c.type !== "colorless" ? c.type : undefined));
      if (t) return [`${TYPE_JA[t]}ポケモン`, `${TYPE_EN[t]} Pokémon`];
      const st = most((c) => (c.stage && c.stage !== "basic" ? c.stage : undefined));
      if (st) return [`${STAGE_JA[st]}ポケモン`, `${st === "stage1" ? "Stage 1" : "Stage 2"} Pokémon`];
      const names = [...new Map([...cs].sort((a, b) => ease(b) - ease(a)).map((c) => [c.nameEn, c])).values()].slice(0, 2);
      const more = new Set(cs.map((c) => c.nameEn)).size > 2;
      return [names.map((c) => c.nameJa).join("・") + (more ? "など" : ""), names.map((c) => c.nameEn).join(", ") + (more ? ", etc." : "")];
    };
    const shared: { y: AppCard; both: AppCard[]; score: number }[] = [];
    const rx = receiversOf(x);
    if (rx.size >= 3) {
      for (const y of supporters) {
        if (y.id === x.id) continue;
        const ry = receiversOf(y);
        if (ry.size < 3) continue;
        // 重なる相手は、2枚のどちらとも本当に結べる（タイプ・エネの色・名指しの条件が合う）ものだけ数える
        const ok = (a: AppCard, c: AppCard) => typeFits(a, c) && energyFit(a, c) === 1 && !onlyWith(a, c) && !onlyWith(c, a);
        const both = [...rx].filter((id) => ry.has(id)).map((id) => byId.get(id)!).filter((c) => c && ok(x, c) && ok(y, c));
        if (both.length >= 3 && both.length / Math.min(rx.size, ry.size) >= 0.3) {
          const quality = both.reduce((n, c) => n + ease(c), 0) / both.length;
          // 理由に名前を出す相手は、相性のいいカードの一覧に実際に出るものにしたいので、最後に足す（下の shared）
          shared.push({ y, both, score: quality * BURDEN[burden(x) + burden(y)] });
        }
      }
    }

    // 特定タイプのエネ加速 ↔ そのタイプの重いワザ（自分にしか付けない加速は除く）
    if (accelSels(x).length) {
      for (const c of data.cards) {
        for (const t of x.accelTypes) {
          if (t !== "colorless" && c.type === t && heavyOf(c) && accelSels(x).some((sel) => reaches(sel, x, c, "supply.energy.many"))) pushRule(c, 2, `${TYPE_JA[t]}エネ加速の受け手`, `Receives ${TYPE_EN[t]} Energy acceleration`);
        }
      }
    }
    if (x.type && heavyOf(x)) {
      for (const c of suppliers.get("supply.energy.many") ?? []) {
        if (c.accelTypes.includes(x.type) && accelSels(c).some((sel) => reaches(sel, c, x, "supply.energy.many"))) pushRule(c, 2, `${TYPE_JA[x.type]}エネを加速できる`, `Accelerates ${TYPE_EN[x.type]} Energy`);
      }
    }

    // 同じタイプ・名指しタイプのものを少し優先
    const affinity = new Set([x.type, ...x.typeRefs, ...x.accelTypes].filter(Boolean));
    for (const p of out.values()) if (typesOf(p.card).some((t) => affinity.has(t))) p.score += 0.5;
    // 同名でも効果が違えば別のカードなので、まとめずに並べる
    // 「どちらも〇〇と相性がいい」は、〇〇が一覧（上位 limit 件）に出ているときだけ。名前もその中から選ぶ
    const sorted = () => [...out.values()].sort((a, b) => b.score - a.score || a.card.order - b.card.order);
    // 足すと順位が動くので、一覧が変わらなくなるまで（数回）付け直す
    const label = (both: AppCard[], visible: AppCard[]): [string, string] => {
      const [ja, en] = commonGroup(visible);
      const more = visible.length < both.length && !ja.endsWith("など") && !ja.endsWith("ポケモン");
      return [`どちらも${ja}${more ? "など" : ""}と相性がいい`, `Both pair well with ${en}${more ? ", etc." : ""}`];
    };
    const given = new Map<string, { ja: string; en: string; score: number }>();
    const take = (y: AppCard) => {
      const g = given.get(y.id);
      const p = out.get(y.id);
      if (!g || !p) return;
      p.score -= g.score;
      const i = p.reasons.indexOf(g.ja);
      if (i >= 0) {
        p.reasons.splice(i, 1);
        p.reasonsEn.splice(i, 1);
      }
      if (!p.reasons.length) out.delete(y.id);
      given.delete(y.id);
    };
    for (let round = 0; round < 4; round++) {
      const shown = new Set(sorted().slice(0, limit).map((p) => p.card.id));
      let changed = false;
      for (const { y, both, score } of shared) {
        const visible = both.filter((c) => shown.has(c.id) && c.id !== y.id);
        const want = visible.length ? label(both, visible) : undefined;
        const g = given.get(y.id);
        if (g && want && g.ja === want[0]) continue;
        if (!g && !want) continue;
        take(y);
        changed = true;
        if (!want || !typeFits(x, y) || onlyWith(x, y) || onlyWith(y, x)) continue;
        const sc = score * energyFit(x, y);
        push(y, sc, want[0], want[1]);
        given.set(y.id, { ja: want[0], en: want[1], score: sc });
      }
      if (!changed) break;
    }
    return sorted().slice(0, limit);
  }

  /**
   * 進化ライン: 進化元（たね・1進化）→ このカードと同じ名前のカード → 進化先（1進化・2進化）を、段ごとに全部返す。
   * 進化は名前でつながるので、別のパックのカードも含める（例: リオル3種 → ルカリオ・ルカリオex・メガルカリオex）
   */
  /** ポケモンの種類（ex・メガシンカ・X/Y・リージョンフォームの違いを除いた名前） */
  const species = (nameEn: string) =>
    nameEn
      .replace(/^Mega /, "")
      .replace(/^(Alolan|Galarian|Hisuian|Paldean) /, "")
      .replace(/ ex$/, "")
      .replace(/ [XY]$/, "");
  function evolutionLine(x: AppCard): { label: string; stage?: AppCard["stage"]; fossil?: true; cards: AppCard[] }[] {
    const sorted = (ids: Iterable<string>) =>
      [...new Set(ids)].map((id) => byId.get(id)!).filter(Boolean).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id, "en", { numeric: true }));
    // 同じ段には、同じポケモンの ex・メガシンカex・リージョンフォームも並べる（ルカリオ と メガルカリオex、リザードン と リザードンex）。
    // ただし進化のしかたが同じものだけ: 同じポケモンから進化し、同じポケモンに進化できる
    // （ピカチュウex はライチュウに進化できないので、ピカチュウの段に並べない。イーブイex は特性でブイズに進化できるので並べる）
    const sp = species(x.nameEn);
    const names = (ids: string[]) => [...new Set(ids.map((id) => byId.get(id)?.nameEn ?? ""))].sort().join("|");
    const sameWay = (c: AppCard) => names(c.evolvesFrom) === names(x.evolvesFrom) && names(c.evolvesTo) === names(x.evolvesTo);
    const same = data.cards.filter((c) => c.kind === x.kind && c.stage === x.stage && (c.nameEn === x.nameEn || (species(c.nameEn) === sp && sameWay(c)))).map((c) => c.id);
    const prev1 = sorted(same.flatMap((id) => byId.get(id)!.evolvesFrom));
    const prev2 = sorted(prev1.flatMap((c) => c.evolvesFrom));
    const next1 = sorted(same.flatMap((id) => byId.get(id)!.evolvesTo));
    const next2 = sorted(next1.flatMap((c) => c.evolvesTo));
    // 化石（かせき）は、たねポケモンの代わりに進化のはじまりになる
    const label = (cs: AppCard[]) => (cs[0]?.stage ? STAGE_JA[cs[0].stage] : cs[0]?.kind === "fossil" ? "化石" : "");
    const self = sorted(same);
    return [prev2, prev1, self, next1, next2].filter((l) => l.length).map((cards) => ({ label: label(cards), stage: cards[0]?.stage, ...(cards[0]?.kind === "fossil" ? { fossil: true as const } : {}), cards }));
  }

  /** 進化ラインにいるカードの名前（相性のいいカードからは除く） */
  const lineCache = new Map<string, Set<string>>();
  function lineNames(x: AppCard): Set<string> {
    let r = lineCache.get(x.nameEn);
    if (!r) {
      r = new Set([x.nameEn]);
      const walk = (c: AppCard, dir: "evolvesFrom" | "evolvesTo", seen = new Set<string>()) => {
        for (const id of c[dir]) {
          if (seen.has(id)) continue;
          seen.add(id);
          const n = byId.get(id);
          if (!n) continue;
          r!.add(n.nameEn);
          walk(n, dir, seen);
        }
      };
      for (const c of data.cards) if (c.nameEn === x.nameEn) {
        walk(c, "evolvesFrom");
        walk(c, "evolvesTo");
      }
      lineCache.set(x.nameEn, r);
    }
    return r;
  }

  /** カードが出てくる攻略記事の組み合わせ */
  const combos = (x: AppCard) => combosOf.get(x.id) ?? [];
  /** 大会での使われ方: 全体の採用率と、よく入っているデッキタイプ */
  const usage = (x: AppCard) => ({ rate: data.meta?.usage[x.id] ?? 0, archetypes: (archOf.get(x.id) ?? []).filter((a) => a.rate >= 0.25) });

  return { partners, evolutionLine, combos, usage };
}
