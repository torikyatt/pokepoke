// 口語検索エンジン（SPEC 4）。実行時にLLMは使わず、辞書マッチとスコアリングだけで完結する。
//   1. 数値パターン（コスト・HP・ダメージ・にげる）を正規表現で先に抜く
//   2. カード名 → 表現辞書の順に最長一致でタグ・タイプ・種別などに変換する
//   3. どこにも当たらなかった区間は全文検索語として残す
// タイプ・種別・数値は「ハード条件」（満たさないカードは除外）、タグは「ソフト条件」（一致の重みで並べる）。
import { normalize } from "./normalize.ts";
import { looseRomaji, romajiKey } from "./romaji.ts";
import { ACTIONS, buildSignatures, conceptsOf, GENERIC, KINDS, kindWordsOf, leftover, matchSignatures, SOURCES, subset, widen } from "./concepts.ts";
import type { AppCard, AppData, AppEffect, CardGroup, CardKind, EnergyType, LexEntry, LexTarget, Rule, Stage } from "../types.ts";
import { GROUP_EN, GROUP_JA, KIND_EN, KIND_JA, STAGE_EN, STAGE_JA, TYPE_EN, TYPE_JA } from "../types.ts";

type Op = "eq" | "ge" | "le";
// word: 表現辞書で当たった言葉（正規化済み）。その条件を満たさないカードでも、カードの文にこの言葉があれば当てる
// read: 読めた言葉から作った全文の条件（読めなかった言葉として記録しない）
export type Cond = { id: string; label: string; en: string; weight?: number; word?: string; read?: boolean } & (
  | { kind: "tag"; tag: string }
  | { kind: "type"; type: EnergyType }
  | { kind: "cardKind"; value: CardKind | "trainer" }
  | { kind: "stage"; value: Stage | "evolved" }
  | { kind: "rule"; value: Rule | "any_ex" | "not_ex" }
  | { kind: "group"; value: CardGroup }
  | { kind: "slot"; value: "attack" | "ability" }
  | { kind: "variable" }
  | { kind: "cost"; type: EnergyType; n: number }
  | { kind: "costTyped"; n: number }
  | { kind: "costHas"; type: EnergyType } // そのタイプのエネを使うワザ（「水技」）
  | { kind: "costTotal"; op: Op; n: number }
  | { kind: "damage"; op: Op; n: number; base?: true } // base: 効果で増える分を入れず、ワザに書かれた数字だけで見る
  | { kind: "hp"; op: Op; n: number }
  | { kind: "retreat"; op: Op; n: number }
  | { kind: "weakness"; type: EnergyType }
  | { kind: "name"; name: string; ids?: string[]; pin?: boolean } // ids: ローマ字で探したときの、当たったカード。pin: ほかの条件と一緒に出し、先頭に置く名前（ほかの条件で絞らない）
  | { kind: "text"; term: string }
  | { kind: "deck"; archs: string[] } // 大会のデッキタイプに入っているカード
  | { kind: "partner"; cards: string[]; deck?: boolean } // そのカードと相性のいいカード。deck: 「〇〇デッキ」（そのカードと進化ラインを先頭に）
  | { kind: "meta" } // 大会でよく使われるカード
  | { kind: "latest" } // 最新のカード: いちばん新しいパックと、それ以降に出たカード（プロモ・スペシャルパック・実装予定のカード）
  | { kind: "set"; code: string } // パック名（「デュアルフュージョン」）: そのパックに入っているカード
  | { kind: "sort"; by: "hp" | "damage"; desc: boolean } // 「HP最大」「火力がいちばん高い」: その数字の順に並べる
);

/** 並べる順の点数に効く条件（ないときは図鑑順で並べる） */
export const SCORED_KINDS: Cond["kind"][] = ["tag", "variable", "name", "text", "deck", "partner", "meta", "sort"];

export interface Hit {
  card: AppCard;
  score: number;
  loose?: boolean; // 条件にゆるく当たった（言葉が文にあるだけ・「グッズ」で探したどうぐ）。図鑑順でも後ろに並べる
  print?: string; // 一覧で見せる絵柄（収録ID）。「最新のカード」で、新しいパックに再録された絵柄
  matched: string[]; // 一致した条件のID
  effects: string[]; // 一致したワザ・特性の名前
  effectsEn: string[];
  note?: string; // 大会データでの数字（「採用率 95%」など）
  noteEn?: string;
}

const OP_JA: Record<Op, string> = { eq: "", ge: "以上", le: "以下" };
const OP_EN: Record<Op, string> = { eq: "", ge: "+", le: " or less" };
const opOf = (s: string | undefined): Op => (!s ? "eq" : /以上|超/.test(s) ? "ge" : "le");
/** 英語の照合用: normalize（小文字・記号→空白）のうえで、アクセント記号・アポストロフィ・ハイフンを外す（Pokémon's → pokemons） */
export const enKey = (s: string) =>
  normalize(s.replace(/['’]/g, "").replace(/-/g, " "))
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
// 英語の比較の言い方: 前（at least 100）・後ろ（100 or more）
const GE_EN = "at least|over|above|more than|greater than|min(?:imum)?";
const LE_EN = "at most|up to|under|below|less than|fewer than|max(?:imum)?";
const POST_GE_EN = "or more|or higher|or greater|and up|and above|plus";
const POST_LE_EN = "or less|or lower|or fewer|and below|and under";
const opEn = (pre?: string, post?: string, dflt: Op = "eq"): Op =>
  new RegExp(`^(?:${GE_EN}|${POST_GE_EN})$`).test(pre ?? post ?? "") ? "ge" : new RegExp(`^(?:${LE_EN}|${POST_LE_EN})$`).test(pre ?? post ?? "") ? "le" : dflt;
const PRE_EN = `(?:(${GE_EN}|${LE_EN})\\s+)?`;
const POST_EN = `(?:\\s+(${POST_GE_EN}|${POST_LE_EN}))?`;
const TYPE_WORD_EN: [string, EnergyType][] = [
  ["grass", "grass"], ["fire", "fire"], ["water", "water"], ["lightning", "lightning"], ["electric", "lightning"], ["psychic", "psychic"],
  ["fighting", "fighting"], ["darkness", "darkness"], ["dark", "darkness"], ["metal", "metal"], ["steel", "metal"], ["dragon", "dragon"], ["colorless", "colorless"],
];
const TYPE_RE_EN = TYPE_WORD_EN.map(([w]) => w).join("|");
// 1文字のタイプの略し方（英語版カードゲームの書き方: G草 R炎 W水 L雷 P超 F闘 D悪 M鋼 C無色）
const TYPE_ABBR_EN: Record<string, string> = { g: "grass", r: "fire", w: "water", l: "lightning", p: "psychic", f: "fighting", d: "darkness", m: "metal", c: "colorless" };
// タイプの言葉が、カードではなくタイプを指している言い方（「psychic energy」「2 psychic」「weak to psychic」）。
// サポート「サイキッカー」（Psychic）の名前と区別する
const TYPE_CTX_AFTER_EN = "\\s+(?:energy|energies|types?|attacks?|attackers?|pokemon|decks?|basics?|stage|ex)(?![a-z0-9])";
const TYPE_CTX_BEFORE_EN = "(?:\\d|weak(?:ness)?(?:\\s+(?:to|is|against))?)\\s*";
const typeOfEn = (w: string) => TYPE_WORD_EN.find(([x]) => x === w)![1];
// 英語圏でよく使われるカードのあだ名・くっつけ書き → カード名（照合用の形）
const NICK_EN: Record<string, string> = {
  zard: "charizard", zards: "charizard", gardy: "gardevoir", garde: "gardevoir", gardi: "gardevoir", gardev: "gardevoir",
  gyara: "gyarados", rayq: "rayquaza", arti: "articuno", serp: "serperior", gio: "giovanni",
  pokeball: "poke ball", pokeballs: "poke ball", xspeed: "x speed", redcard: "red card",
  "prof research": "professors research", "profs research": "professors research",
};
const NUM_EN: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5 };
const numEn = (w: string) => NUM_EN[w] ?? +w;
// 英単語の語尾の変化（複数形・三単現・過去形・進行形）
const INFLECT = "(?:s|es|d|ed|ing)?";
const N_EN = "(\\d+|zero|one|two|three|four|five)";
// 英語の検索文から外す言葉
const STOP_EN = new Set(
  ("a an the with that which who whom for to of and or in on at by as from into my me i you we show find search look looking want need give list any some all every " +
    "card cards pokemon is are be been it its can could will would should has have having get gets got good great best better strong strongest powerful nice useful " +
    "work works working use uses used using this these those what how when where also only just more most very really please lot lots").split(" "),
);
const cmp = (v: number | undefined, op: Op, n: number) => v !== undefined && (op === "eq" ? v === n : op === "ge" ? v >= n : v <= n);

// 条件（日本語と英語の表示名つき）
const retreatCond = (op: Op, n: number): Cond => ({ id: `retreat:${op}${n}`, kind: "retreat", op, n, label: `にげる${n}${OP_JA[op]}`, en: `Retreat ${n}${OP_EN[op]}` });
const hpCond = (op: Op, n: number): Cond => ({ id: `hp:${op}${n}`, kind: "hp", op, n, label: `HP${n}${OP_JA[op]}`, en: `HP ${n}${OP_EN[op]}` });
const damageCond = (op: Op, n: number): Cond => ({ id: `damage:${op}${n}`, kind: "damage", op, n, label: `${n}ダメージ${OP_JA[op]}`, en: `${n}${OP_EN[op]} damage` });
// アグロ・donk の「少ないエネで大きく殴る」は、運やエネの追加に頼らないダメージ（ワザに書かれた数字）で見る
const baseDamageCond = (op: Op, n: number): Cond => ({ ...(damageCond(op, n) as Extract<Cond, { kind: "damage" }>), id: `damage:${op}${n}:base`, base: true });
const weakCond = (t: EnergyType): Cond => ({ id: `weakness:${t}`, kind: "weakness", type: t, label: `弱点${TYPE_JA[t]}`, en: `Weak to ${TYPE_EN[t]}` });
const costCond = (t: EnergyType, n: number): Cond => ({ id: `cost:${t}${n}`, kind: "cost", type: t, n, label: `${TYPE_JA[t]}エネ${n}`, en: `${n} ${TYPE_EN[t]} Energy` });
const costTotalCond = (op: Op, n: number): Cond => ({
  id: `costTotal:${op}${n}`, kind: "costTotal", op, n, label: `合計${n}エネ${OP_JA[op] || "以下"}`, en: `${n}${op === "ge" ? "+" : op === "eq" ? "" : " or fewer"} Energy total`,
});
const textCond = (term: string): Cond => ({ id: `text:${term}`, kind: "text", term, label: `「${term}」を含む`, en: `Contains "${term}"`, weight: 0.4 });
const sortCond = (by: "hp" | "damage", desc: boolean): Cond => ({
  id: `sort:${by}${desc ? "" : ":asc"}`, kind: "sort", by, desc,
  label: by === "hp" ? `HPが${desc ? "高い" : "低い"}順` : `ワザのダメージが${desc ? "大きい" : "小さい"}順`,
  en: by === "hp" ? `${desc ? "Highest" : "Lowest"} HP first` : `${desc ? "Highest" : "Lowest"} damage first`,
});
const META: Cond = { id: "meta", kind: "meta", label: "大会でよく使われる", en: "Popular in tournaments", weight: 1 };
const OHKO: Cond = { id: "damage:ge150", kind: "damage", op: "ge", n: 150, label: "150ダメージ以上（ワンパン級）", en: "150+ damage (one-hit KO)" };
const FAST: Cond = { id: "costTotal:le1", kind: "costTotal", op: "le", n: 1, label: "1エネ以下で使える（速攻）", en: "Usable with 1 Energy or less (fast)" };
const COLORLESS_ONLY: Cond = { id: "costTyped", kind: "costTyped", n: 0, label: "無色エネだけで使える", en: "Colorless Energy only" };
/** 「〇エネを含む技」: そのタイプのエネを1つ以上使うワザ（無色も） */
const costHasCond = (t: EnergyType): Cond => ({ id: `costHas:${t}`, kind: "costHas", type: t, label: `${TYPE_JA[t]}エネを使うワザ`, en: `Attack using ${TYPE_EN[t]} Energy` });
/** 「無色技」「水エネのワザ」: ワザに要るエネのタイプ（ポケモン自身のタイプとは別）。無色は無色エネだけで使えるワザ */
const attackTypeCond = (t: EnergyType): Cond => (t === "colorless" ? COLORLESS_ONLY : costHasCond(t));

// 数値パターンで使うタイプ名（正規化後）
const TYPE_WORD: [string, EnergyType][] = [
  ["無色", "colorless"], ["むしよく", "colorless"], ["草", "grass"], ["くさ", "grass"], ["炎", "fire"], ["ほのお", "fire"], ["火", "fire"],
  ["水", "water"], ["みず", "water"], ["雷", "lightning"], ["かみなり", "lightning"], ["でんき", "lightning"], ["電気", "lightning"],
  ["超", "psychic"], ["えすぱ", "psychic"], ["闘", "fighting"], ["格闘", "fighting"], ["かくとう", "fighting"],
  ["悪", "darkness"], ["あく", "darkness"], ["鋼", "metal"], ["はがね", "metal"], ["どらごん", "dragon"],
];
const TYPE_RE = TYPE_WORD.map(([w]) => w).sort((a, b) => b.length - a.length).join("|");
const typeOf = (w: string) => TYPE_WORD.find(([x]) => x === w)![1];
const CMP = "(以上|以下|まで|以内|未満|超え|超)?";

// 検索文から外す言葉（全文検索語に残しても意味がない）
const FILLER = /^(によつて|よつて|について|の|が|を|に|で|と|は|も|や|へ|な|だ|から|まで|して|する|できる|される|いる|ある|いい|よい|系|やつ|もの|こと|かんじ|感じ|よう|ような|ように|ようにする|ほしい|欲しい|さがして|探して|おしえて|教えて|ください|かど|ぽけもん|ひつよう|必要|えねが|えねは|でいい|強い|つよい|一覧|全部|使える|使う|つかえる|つかう|打てる|撃てる)+|(付与|ふよ|の|が|を|に|で|と|は|も|や|へ|な|だ|する|できる|いい|系|やつ|もの|かど|かんじ|よう|ような|ように|ようにする|でいい|使える|使う|つかえる|つかう|打てる|撃てる)+$/g;

// 助詞（と・で・に・だ…）と同じ字で始まる言葉。全文検索語にするとき、頭を助詞として削らない
const PROTECT = /^(とらつしゆ|とれなず|とくしゆ|どうぐ|でつき|にげる|だめじ|なかま|のこり|はんぶん|もどす|もどる|へんか)/;
const FILLER_LEAD_ONE = new RegExp(`^(?:${FILLER.source.slice(2, FILLER.source.indexOf(")+|"))})`);
const FILLER_TAIL = /(付与|ふよ|の|が|を|に|で|と|は|も|や|へ|な|だ|する|できる|いい|系|やつ|もの|かど|かんじ|よう|ような|ように|ようにする|でいい|使える|使う|つかえる|つかう|打てる|撃てる)+$/g;

export interface EngineOptions {
  /** 相性のいいカード（「〇〇と相性がいい」の検索に使う） */
  partners?: (c: AppCard, limit?: number) => { card: AppCard; score: number }[];
}

export function createEngine(data: AppData, opts: EngineOptions = {}) {
  const tagJa = new Map(data.tags.map((t) => [t.id, t.ja]));
  const tagEn = new Map(data.tags.map((t) => [t.id, t.en ?? t.ja]));
  // 表現辞書（正規化済み表現 → 項目）
  const lex = new Map<string, LexEntry[]>();
  let maxLen = 0;
  for (const e of data.lexicon) {
    const n = normalize(e.expr).replace(/ /g, "");
    if (!n) continue;
    (lex.get(n) ?? lex.set(n, []).get(n)!).push(e);
    maxLen = Math.max(maxLen, n.length);
  }
  const lexKeys = [...lex.keys()];
  // カード名（正規化）。3文字以上だけ（短い名前は他の言葉に紛れる）
  // 姿違い（「イエッサンex（メス）」）は、かっこを外した名前（「イエッサンex」）でも
  const names = [...new Set(data.cards.flatMap((c) => [c.nameJa, c.nameJa.replace(/（[^）]*）/g, "")].map((n) => normalize(n).replace(/ /g, ""))))].filter((n) => n.length >= 3).sort((a, b) => b.length - a.length);
  // 大会のデッキタイプ: 「メガルカリオex＆ルカリオ」のような名前全体と、デッキ名になっているカードの名前（ex を省いた形も）
  const archetypes = data.meta?.archetypes ?? [];
  const archById = new Map(archetypes.map((a) => [a.id, a]));
  const deckWords: { word: string; archs: string[]; label: string; labelEn: string }[] = [];
  const deckWordsEn: typeof deckWords = []; // 英語（「mega lucario ex deck」）。word は単語を空白で区切ったまま
  {
    const byWord = new Map<string, { archs: Set<string>; label: string; labelEn: string }>();
    const byWordEn = new Map<string, { archs: Set<string>; label: string; labelEn: string }>();
    const addWord = (m: typeof byWord, w: string, arch: string, label: string, labelEn: string) => {
      if (w.length < 2) return;
      const e = m.get(w) ?? m.set(w, { archs: new Set(), label, labelEn }).get(w)!;
      e.archs.add(arch);
    };
    const byIdAll = new Map(data.cards.map((c) => [c.id, c]));
    for (const a of archetypes) {
      addWord(byWord, normalize(a.nameJa).replace(/ /g, ""), a.id, a.nameJa, a.nameEn);
      addWord(byWordEn, enKey(a.nameEn), a.id, a.nameJa, a.nameEn);
      for (const k of a.keys) {
        const c = byIdAll.get(k);
        if (!c) continue;
        const w = normalize(c.nameJa).replace(/ /g, "");
        addWord(byWord, w, a.id, c.nameJa, c.nameEn);
        addWord(byWord, w.replace(/ex$/, ""), a.id, c.nameJa.replace(/ex$/, ""), c.nameEn.replace(/ ex$/, ""));
        const we = enKey(c.nameEn);
        addWord(byWordEn, we, a.id, c.nameJa, c.nameEn);
        addWord(byWordEn, we.replace(/ ex$/, ""), a.id, c.nameJa.replace(/ex$/, ""), c.nameEn.replace(/ ex$/, ""));
      }
    }
    for (const [word, v] of byWord) deckWords.push({ word, archs: [...v.archs], label: v.label, labelEn: v.labelEn });
    for (const [word, v] of byWordEn) if (word.length >= 3) deckWordsEn.push({ word, archs: [...v.archs], label: v.label, labelEn: v.labelEn });
    deckWords.sort((a, b) => b.word.length - a.word.length);
    deckWordsEn.sort((a, b) => b.word.length - a.word.length);
  }
  // 英語のカード名（3文字以上）→ カード
  const enNames = new Map<string, AppCard[]>();
  // 姿違いの名前は、姿の言葉を外した名前でも引ける（「ogerpon ex」→ Teal Mask Ogerpon ex、「castform」→ 3つの姿）
  const EN_FORM = /\b(?:(?:teal|hearthflame|wellspring|cornerstone)\s*mask\s*|(?:rainy|snowy|sunny)\s+form\b|(?:dawn\s+wings|dusk\s+mane)\s+)/gi;
  for (const c of data.cards) {
    for (const n of new Set([enKey(c.nameEn), enKey(c.nameEn.replace(EN_FORM, " "))])) {
      if (n.length < 3) continue;
      const cs = enNames.get(n) ?? enNames.set(n, []).get(n)!;
      if (!cs.includes(c)) cs.push(c);
    }
  }
  const enNameList = [...enNames.keys()].sort((a, b) => b.length - a.length);
  // 英語の表現辞書（長いものから当てる）
  const lexEn = new Map<string, LexEntry[]>();
  for (const e of data.lexiconEn ?? []) {
    const k = enKey(e.expr);
    if (k) (lexEn.get(k) ?? lexEn.set(k, []).get(k)!).push(e);
  }
  const lexEnList = [...lexEn.keys()].sort((a, b) => b.length - a.length);
  // ローマ字（hakase・dakurai・monomane）: カード名と表現辞書を、ゆるいローマ字にしたもの。漢字はよみを使う
  const kanji = /[一-龯々〆]/;
  const romajiNames = new Map<string, AppCard[]>();
  for (const c of data.cards) {
    const src = c.nameKana ?? c.nameJa;
    if (kanji.test(src)) continue;
    const k = romajiKey(src);
    if (k.length >= 3) (romajiNames.get(k) ?? romajiNames.set(k, []).get(k)!).push(c);
  }
  const romajiLex = new Map<string, LexEntry[]>();
  for (const e of data.lexicon) {
    const src = e.kana ?? e.expr;
    if (kanji.test(src)) continue;
    const k = romajiKey(src);
    if (k.length >= 3) (romajiLex.get(k) ?? romajiLex.set(k, []).get(k)!).push(e);
  }
  // 「〇〇と相性がいい」の〇〇に使うカード名（2文字以上）。
  // 姿違いの名前は、かっこを外した名前でも引ける（「イエッサンex」→ イエッサンex（メス）、「オドリドリ」→ 4つの姿すべて）
  const cardsByName = new Map<string, AppCard[]>();
  const addName = (n: string, c: AppCard) => {
    const cs = cardsByName.get(n) ?? cardsByName.set(n, []).get(n)!;
    if (!cs.includes(c)) cs.push(c);
  };
  for (const c of data.cards) {
    addName(normalize(c.nameJa).replace(/ /g, ""), c);
    if (/（/.test(c.nameJa)) addName(normalize(c.nameJa.replace(/（[^）]*）/g, "")).replace(/ /g, ""), c);
  }
  // 「サーナイトex」のように、メガシンカexの「メガ」を省いた名前でも（その名前のカードが別に無いときだけ）
  for (const c of data.cards) {
    const m = /^めが(.+ex)$/.exec(normalize(c.nameJa).replace(/ /g, ""));
    if (m && (!cardsByName.has(m[1]) || cardsByName.get(m[1])!.every((x) => x.rule === "mega_ex"))) addName(m[1], c);
  }
  const partnerNames = [...cardsByName.keys()].filter((n) => n.length >= 2).sort((a, b) => b.length - a.length);
  const cardNameKeys = [...cardsByName.keys()];
  /** 名前を比べるときの厳しめの形: カタカナをひらがなにするだけ（伸ばす音・小さい字はそのまま） */
  const strictKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/\s+/g, "");
  const strictNames = new Map(data.cards.map((c) => [c.id, strictKey(c.nameJa)]));
  /** 表示名: 姿が違うカードをまとめて指すときは、かっこ・姿の言葉を外した名前 */
  //   違うカードをいくつか指すときは「カイリュー＆タケルライコ」
  const nameJaOf = (cs: AppCard[]) =>
    new Set(cs.map((c) => c.nameJa)).size === 1 ? cs[0].nameJa : [...new Set(cs.map((c) => c.nameJa.replace(/（[^）]*）/g, "")))].join("＆");
  const nameEnOf = (cs: AppCard[]) =>
    new Set(cs.map((c) => c.nameEn)).size === 1 ? cs[0].nameEn : [...new Set(cs.map((c) => c.nameEn.replace(EN_FORM, " ").replace(/\s+/g, " ").trim()))].join(" & ");
  const cardById = new Map(data.cards.map((c) => [c.id, c]));
  /** 進化ライン（進化前を上へ、進化後を下へたどる。きょうだいの進化先は入れない） */
  const lineOf = (c: AppCard): AppCard[] => {
    const out = new Map<string, AppCard>([[c.id, c]]);
    const walk = (x: AppCard, key: "evolvesFrom" | "evolvesTo") => {
      for (const id of x[key]) {
        const y = cardById.get(id);
        if (!y || out.has(y.id)) continue;
        out.set(y.id, y);
        walk(y, key);
      }
    };
    walk(c, "evolvesFrom");
    walk(c, "evolvesTo");
    return [...out.values()];
  };
  // 大会で一緒に使われた割合（[カードA, カードB, デッキ数, AのデッキでBを使う割合, BのデッキでAを使う割合]）
  const coUse = new Map<string, Map<string, number>>();
  for (const [a, b, , ab, ba] of data.meta?.pairs ?? []) {
    (coUse.get(a) ?? coUse.set(a, new Map()).get(a)!).set(b, ab);
    (coUse.get(b) ?? coUse.set(b, new Map()).get(b)!).set(a, ba);
  }
  const partnerCache = new Map<string, Map<string, number>>();
  /** そのカードを使った大会のデッキ（おすすめ順の上位）が3件以上あるカード */
  const coreOf = (ids: string[]) => ids.map((id) => data.deckCore?.[id]).filter((x) => x && x.n >= 3) as NonNullable<AppData["deckCore"]>[string][];
  /** 「〇〇デッキ」で、大会のおすすめ上位のデッキでの採用率（カード → 0〜1）。大会のデータが無ければ undefined */
  const coreRates = (ids: string[]) => {
    const cores = coreOf(ids);
    if (!cores.length) return undefined;
    const m = new Map<string, number>();
    for (const core of cores) for (const [o, r] of core.cards) m.set(o, Math.max(m.get(o) ?? 0, r));
    return m;
  };
  /**
   * 相性のいいカード → 点（4まで）。deck のときは、並べる順の点そのもの:
   *   大会のおすすめ上位のデッキがあれば、そのカード 12・ほかは採用率×10（大会で一緒に使われている順）
   *   無ければ、そのカード 11・進化ライン 10・相性のいいカード（4まで）
   */
  const partnerScores = (ids: string[], deck = false) => {
    const key = `${deck ? "d" : "p"}:${ids.join(",")}`;
    let m = partnerCache.get(key);
    if (!m && deck) {
      const rates = coreRates(ids);
      if (rates) {
        m = new Map([...rates].map(([o, r]) => [o, 10 * r]));
        for (const id of ids) m.set(id, 12);
        partnerCache.set(key, m);
        return m;
      }
    }
    if (!m) {
      m = new Map();
      for (const id of ids) {
        const c = cardById.get(id);
        if (!c || !opts.partners) continue;
        for (const p of opts.partners(c, 80)) m.set(p.card.id, Math.max(m.get(p.card.id) ?? 0, p.score));
      }
      // 効果で結べない定番のトレーナーズ（博士の研究など）は、大会で一緒に使われた割合で
      if (!m.size) for (const id of ids) for (const [o, r] of coUse.get(id) ?? []) if (r >= 0.3) m.set(o, Math.max(m.get(o) ?? 0, 4 * r));
      // どのデッキにも入るカード（博士の研究は 99%）は、組む相手を選ばないので、大会でよく使われるカードを並べる
      if (!m.size)
        for (const [o, u] of Object.entries(usage).sort((a, b) => b[1] - a[1]).slice(0, 41))
          if (!ids.includes(o) && cardById.has(o)) m.set(o, 4 * u);
      if (deck) {
        for (const [o, s] of m) m.set(o, Math.min(4, s));
        for (const id of ids) for (const c of lineOf(cardById.get(id)!)) m.set(c.id, ids.includes(c.id) ? 11 : 10);
      }
      partnerCache.set(key, m);
    }
    return m;
  };
  const usage = data.meta?.usage ?? {};
  // 最新のカード: いちばん新しいパック（プロモ・スペシャルパックのような小さいものは除く）と、その発売日以降に出たカード
  // （スペシャルパック）、いま配っているプロモ（data/promo-events.yaml）（scripts/lib/latest.ts と同じ決め方）。
  // 実装予定のカード（次の新パック）があるあいだは、それだけ
  const latest = (() => {
    const setDate = new Map(data.sets.map((s) => [s.code, s.released]));
    const count = new Map<string, number>();
    for (const c of data.cards) if (!c.upcoming) for (const code of c.sets) count.set(code, (count.get(code) ?? 0) + 1);
    const from = [...count].filter(([code, n]) => n >= 50 && !/^p/.test(code) && setDate.get(code)).map(([code]) => setDate.get(code)!).sort().pop() ?? "9999";
    // プロモ（プロモC など）は入れない。いま配っているプロモ（下の events）だけ
    const isNew = (code: string) => !/^p[a-z]$/.test(code) && (setDate.get(code) || "0") >= from;
    // 前からあるカードは、新しいパックにふつうのレアリティ（◇）で再録されたものだけ（フォッコなど）。新しい絵柄で見せる。
    // ☆・✵ などの絵違いが増えただけのもの（ホエルオーexなど）は入れない
    const regular = (r: string) => /^◊+$/.test(r);
    const isOwnNew = (c: (typeof data.cards)[number]) => isNew(c.id.slice(0, c.id.lastIndexOf("-")));
    const prints = new Map<string, string>();
    const reprints = new Set<string>();
    for (const c of data.cards) {
      if (c.upcoming || isOwnNew(c)) continue;
      const p = c.prints.find((p) => isNew(p.set) && regular(p.rarity));
      if (!p) continue;
      reprints.add(c.id);
      if (p.thumb) prints.set(c.id, p.id);
    }
    // いま配っているプロモ（data/promo-events.yaml）は、新しいカードのときだけ。前からあるカードの絵違いのプロモは入れない
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const events = data.cards.filter((c) => c.prints.some((p) => p.id === c.id && p.from && p.until && p.from <= today && today <= p.until)).map((c) => c.id);
    // 実装予定のカード（次の新パック）があれば、それと、いま配っているプロモだけ
    const upcoming = data.cards.filter((c) => c.upcoming);
    if (upcoming.length) return { ids: new Set([...upcoming.map((c) => c.id), ...events]), prints: new Map<string, string>(), main: new Set<string>() };
    // いちばん新しいパック（とそれ以降のパック。プロモは除く）のカードを先頭に
    const main = new Set([...data.cards.filter(isOwnNew).map((c) => c.id), ...reprints]);
    return { ids: new Set([...main, ...events]), prints, main };
  })();
  const LATEST: Cond = { id: "latest", kind: "latest", label: "最新のカード", en: "Newest cards", weight: 1 };
  // パック名（カード名と同じ名前のものは除く）。日本語はひらがなで打っても当たるよう normalize した形で
  const usedSets = new Set(data.cards.flatMap((c) => c.prints.map((p) => p.set)));
  const setNames = data.sets
    .filter((s) => usedSets.has(s.code))
    .map((s) => ({ s, ja: s.nameJa ? normalize(s.nameJa).replace(/ /g, "") : "", en: enKey(s.name).trim() }))
    .filter((x) => !cardsByName.has(x.ja))
    .sort((a, b) => b.ja.length - a.ja.length);
  const setCond = (s: AppData["sets"][number]): Cond => ({ id: `set:${s.code}`, kind: "set", code: s.code, label: `パック「${s.nameJa || s.name}」`, en: `Set: ${s.name}`, weight: 1 });
  // 打ちまちがいの名前（「くらじお」→ グラジオ、「しざりざー」→ シザリガー）: 濁点・半濁点を外した形で比べる
  const seion = (s: string) => s.normalize("NFD").replace(/[\u3099\u309a]/g, "").normalize("NFC");
  const seionNames = [...cardsByName].map(([k, cs]) => [seion(k), cs] as const);
  /** 1文字までの打ちまちがい（入れかえ・抜け・余分）か */
  const near = (a: string, b: string) => {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
  };
  /** 大会のデッキタイプに無いカードの「〇〇デッキ」。大会のおすすめ上位のデッキがあればそれで、無ければ進化ラインと相性のいいカードで */
  const deckOfCond = (cs: AppCard[]): Cond => {
    const ids = cs.map((c) => c.id);
    const core = coreOf(ids);
    const n = Math.max(0, ...core.map((x) => x.n));
    return core.length
      ? { id: `partner-deck:${nameEnOf(cs)}`, kind: "partner", deck: true, cards: ids, label: `「${nameJaOf(cs)}」のデッキ（大会のおすすめ上位${n}件から）`, en: `${nameEnOf(cs)} deck (top ${n} tournament lists)`, weight: 2 }
      : { id: `partner-deck:${nameEnOf(cs)}`, kind: "partner", deck: true, cards: ids, label: `「${nameJaOf(cs)}」のデッキ（進化ラインと相性のいいカード）`, en: `${nameEnOf(cs)} deck (evolution line & partners)`, weight: 2 };
  };

  // 全文検索用の文（カードごと）
  const haystack = new Map<string, { ja: string; en: string; name: string; nameEn: string }>();
  for (const c of data.cards) {
    const effs = effectsOf(c);
    haystack.set(c.id, {
      ja: normalize([c.nameJa, ...effs.flatMap((e) => [e.nameJa ?? "", e.textJa ?? ""])].join(" ")).replace(/ /g, ""),
      en: enKey([c.nameEn, ...effs.flatMap((e) => [e.nameEn ?? "", e.textEn ?? ""])].join(" ")),
      name: normalize(c.nameJa).replace(/ /g, ""),
      nameEn: enKey(c.nameEn),
    });
  }

  // 効果文で名指ししているカードの名前（タケシ「イワーク」「ゴローニャ」・シロナ「ガブリアス」）。
  // カード名で探したとき、そのカードを持ち上げるトレーナーズなども、持っているカードの後ろに出す
  const quoted = new Map<string, { ja: string[]; en: string[] }>();
  {
    const byNameJa = new Map<string, AppCard>();
    for (const c of data.cards) if (!byNameJa.has(c.nameJa)) byNameJa.set(c.nameJa, c);
    for (const c of data.cards) {
      const texts = effectsOf(c).map((e) => e.textJa ?? "").join(" ");
      const ts = [...new Set([...texts.matchAll(/「([^」]+)」/g)].map((m) => byNameJa.get(m[1])).filter((t): t is AppCard => !!t && t.nameJa !== c.nameJa))];
      if (ts.length) quoted.set(c.id, { ja: ts.map((t) => normalize(t.nameJa).replace(/ /g, "")), en: ts.map((t) => enKey(t.nameEn)) });
    }
  }

  // カード名・ワザ名・特性名など（正規化）。読めなかった言葉がこれとぴったり同じなら、名前で探しただけなので記録しない
  const exactNames = new Set<string>();
  for (const c of data.cards) {
    for (const n of [c.nameJa, ...effectsOf(c).map((e) => e.nameJa ?? "")]) if (n) exactNames.add(normalize(n).replace(/ /g, ""));
    for (const n of [c.nameEn, ...effectsOf(c).map((e) => e.nameEn ?? "")]) if (n) exactNames.add(enKey(n));
  }
  // ワザ名・特性名（正規化）→ そのワザ・特性を持つカード。検索の言葉（空白で区切った1つ）がぴったり同じなら、それで探す
  // （「つるのムチ」「ハイドロポンプ」が「つる」「どろ」のような辞書の言葉に分けられないように）
  const effectNames = new Map<string, { ja: string; en: string; ids: string[] }>();
  const effectNamesEn = new Map<string, { ja: string; en: string; ids: string[] }>();
  for (const c of data.cards) {
    for (const e of [...(c.ability ? [c.ability] : []), ...c.attacks]) {
      const ja = e.nameJa ?? e.nameEn ?? "", en = e.nameEn ?? e.nameJa ?? "";
      for (const [m, k] of [[effectNames, ja ? normalize(ja).replace(/ /g, "") : ""], [effectNamesEn, en ? enKey(en) : ""]] as const) {
        if (k.length < 2) continue;
        const v = m.get(k) ?? m.set(k, { ja, en, ids: [] }).get(k)!;
        if (!v.ids.includes(c.id)) v.ids.push(c.id);
      }
    }
  }
  // ワザ・特性の名前を効果文で名指ししているカード（シャガ「りゅうせいぐん」・サイキッカー「サイコキネシス」）も、その名前で当てる。
  // 持っているカードの後ろに足す（並びは図鑑順なので、トレーナーズは後ろになる）
  for (const c of data.cards) {
    const texts = [c.text, c.ability, ...c.attacks].map((e) => e?.textJa ?? "").join(" ");
    for (const m of texts.matchAll(/「([^」]+)」/g)) {
      const v = effectNames.get(normalize(m[1]).replace(/ /g, ""));
      if (!v || v.ids.includes(c.id)) continue;
      v.ids.push(c.id);
      const en = effectNamesEn.get(enKey(v.en));
      if (en && !en.ids.includes(c.id)) en.ids.push(c.id);
    }
  }
  const effectCond = (k: string, v: { ja: string; en: string; ids: string[] }): Cond => ({
    id: `effect:${k}`, kind: "name", name: k, ids: v.ids, weight: 3, label: `ワザ・特性「${v.ja}」`, en: `Attack/Ability "${v.en}"`,
  });
  const dfCache = new Map<string, number>(); // 全文検索語ごとの、その言葉を含むカードの数
  const signatures = buildSignatures(data.lexicon); // タグの言い回しを概念の組にしたもの（ゆるい読み取り用）

  function condOf(t: LexTarget, weight: number, span: string): Cond {
    if ("tag" in t) return { id: `tag:${t.tag}`, kind: "tag", tag: t.tag, label: tagJa.get(t.tag) ?? t.tag, en: tagEn.get(t.tag) ?? t.tag, weight };
    if ("type" in t) return { id: `type:${t.type}`, kind: "type", type: t.type, label: `${TYPE_JA[t.type]}タイプ`, en: `${TYPE_EN[t.type]} type` };
    if ("kind" in t)
      return { id: `kind:${t.kind}`, kind: "cardKind", value: t.kind, label: t.kind === "trainer" ? "トレーナーズ" : KIND_JA[t.kind], en: t.kind === "trainer" ? "Trainer" : KIND_EN[t.kind] };
    if ("stage" in t)
      return { id: `stage:${t.stage}`, kind: "stage", value: t.stage, label: t.stage === "evolved" ? "進化ポケモン" : STAGE_JA[t.stage], en: t.stage === "evolved" ? "Evolved Pokémon" : STAGE_EN[t.stage] };
    if ("rule" in t) {
      const label = { any_ex: "ex", mega_ex: "メガシンカex", not_ex: "ex以外", ex: "ex", normal: "ex以外" }[t.rule];
      const en = { any_ex: "ex", mega_ex: "Mega Evolution ex", not_ex: "Non-ex", ex: "ex", normal: "Non-ex" }[t.rule];
      return { id: `rule:${t.rule}`, kind: "rule", value: t.rule, label, en };
    }
    if ("group" in t) return { id: `group:${t.group}`, kind: "group", value: t.group, label: GROUP_JA[t.group], en: GROUP_EN[t.group] };
    if ("slot" in t) return { id: `slot:${t.slot}`, kind: "slot", value: t.slot, label: t.slot === "attack" ? "ワザ" : "特性", en: t.slot === "attack" ? "Attack" : "Ability" };
    return { id: "variable", kind: "variable", label: `火力が変わる（${span}）`, en: `Variable damage (${span})`, weight };
  }

  /** 検索文を条件に分解する */
  function parse(query: string): Cond[] {
    return explain(query).conds;
  }

  /**
   * 検索文を条件に分解し、読めなかった言葉も返す。
   *   unread: 辞書・タグで読めず、全文検索のまま残った言葉と、意味が分からず捨てた短い言葉（「コインでエネ付与」の「えね付与」）。
   *           ほかの言葉で当たって件数が出ていても、辞書に足すべき言い回しを見つけるために記録する。
   *           カード名・ワザ名・特性名とぴったり同じ言葉は、名前で探しただけなので入れない
   */
  function explain(query: string): { conds: Cond[]; unread: string[] } {
    const dropped: string[] = [];
    const conds: Cond[] = [];
    const add = (c: Cond) => {
      const same = conds.find((x) => x.id === c.id);
      if (!same) conds.push(c);
      else if ((c.weight ?? 0) > (same.weight ?? 0)) same.weight = c.weight;
    };
    let q = enKey(query.replace(/(\d+)\s*\+/g, "$1 or more "));
    // よくある打ちまちがい・ひらがな: 「次の晩」→ 次の番、「1しんか」→ 1進化、「腹バリー」→ ハラバリー、「エネルギー 種類」→ エネの種類
    q = q
      .replace(/(?:次|つぎ)の\s*(?:晩|ばん)/g, "次の番")
      .replace(/(\d|一|二)\s*しんか/g, "$1進化")
      .replace(/腹ばり/g, "はらばり")
      .replace(/えね\s+(?:の\s*)?種類/g, "えねの種類");

    const take = (re: RegExp, f: (m: RegExpExecArray) => void) => {
      q = q.replace(re, (...args) => {
        f(args.slice(0, -2) as unknown as RegExpExecArray);
        return " ";
      });
    };
    const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    function parseEn() {
      // 単語の切れ目で当てる（「heal」が「wheel」の中で当たらないように）。複数語は空白の数を問わない
      const W = (w: string) => `(?<![a-z0-9])${esc(w).replace(/ /g, "\\s+")}`;
      const END = "(?![a-z0-9])";
      // 日本語の名前をそのまま英語にした呼び方（「monster ball」→ Poké Ball）
      q = q.replace(/(?<![a-z])monster\s*balls?(?![a-z])/g, "poke ball");
      // 英語圏のプレイヤーがよく使う、カードのあだ名・くっつけ書き（「zard」→ Charizard、「gardy」→ Gardevoir、「pokeball」→ Poké Ball）
      q = q.replace(new RegExp(`(?<![a-z])(?:${Object.keys(NICK_EN).join("|")})(?![a-z])`, "g"), (m) => NICK_EN[m]);
      // よく使う略語（「dmg」→ damage、「atk」→ attack、「nrg」→ energy、「abil」→ ability）
      q = q.replace(/(?<![a-z])(dmg|atk|atks|nrg|abil|abils)(?![a-z])/g, (m) => ({ dmg: "damage", atk: "attack", atks: "attacks", nrg: "energy", abil: "ability", abils: "abilities" })[m]!);
      // 「2e」（2エネ）
      q = q.replace(/(?<![a-z0-9])(\d)\s*e(?![a-z0-9])/g, "$1 energy");
      // 英語圏の対戦用語（打ちかけの名前「aggro」→ Aggron より先に読む）
      //   aggro: 序盤から少ないエネで大きく殴る（日本語の「アグロ」と同じ）、donk: 先攻・後攻1ターン目から殴れるたね、
      //   big basic: HPの高いたね、pivot: にげるの軽い、入れ替え役のポケモン
      take(new RegExp(`(?<![a-z])aggro(?:\\s+(?:decks?|attackers?|pokemon))?${END}`, "g"), () => {
        add(costTotalCond("le", 2));
        add(baseDamageCond("ge", 70));
        add({ id: "rule:any_ex", kind: "rule", value: "any_ex", label: "ex", en: "ex" });
        add({ id: "stage:basic", kind: "stage", value: "basic", label: STAGE_JA.basic, en: STAGE_EN.basic });
        add({ id: "stage:stage1", kind: "stage", value: "stage1", label: STAGE_JA.stage1, en: STAGE_EN.stage1 });
      });
      take(new RegExp(`(?<![a-z])donk(?:s|ing|ers?)?${END}`, "g"), () => {
        add(FAST);
        add(baseDamageCond("ge", 40));
        add({ id: "stage:basic", kind: "stage", value: "basic", label: STAGE_JA.basic, en: STAGE_EN.basic });
      });
      take(new RegExp(`(?<![a-z])big\\s+basics?${END}`, "g"), () => {
        add({ id: "stage:basic", kind: "stage", value: "basic", label: STAGE_JA.basic, en: STAGE_EN.basic });
        add(hpCond("ge", 130));
      });
      take(new RegExp(`(?<![a-z])pivots?(?:\\s+pokemon)?${END}`, "g"), () => {
        add(retreatCond("le", 1));
        add({ id: "stage:basic", kind: "stage", value: "basic", label: STAGE_JA.basic, en: STAGE_EN.basic });
      });
      // 打ちかけの名前（「professor」→ Professor's Research ほか）: 文まるごとが、カード名の単語の頭と同じなら、その名前で探す
      {
        const w = q.trim();
        if (w.length >= 4 && /^[a-z ]+$/.test(w) && !lexEn.has(w) && !enNames.has(w) && !/^(?:meta|staples?|popular)$/.test(w)) {
          const hit = enNameList.filter((n) => new RegExp(`(?<![a-z])${esc(w)}`).test(n));
          if (hit.length && hit.length <= 12) {
            add({ id: `name:${w}`, kind: "name", name: w, label: `名前に「${w}」`, en: `Name contains "${w}"`, weight: 3 });
            q = "";
          }
        }
      }
      // 「mega lucario ex deck」→ 大会のデッキタイプ。大会のデッキタイプに無いカード（「pikachu ex deck」）は、そのカードと進化ライン＋相性のいいカード。
      // 長い名前から当てる（「hisuian zoroark ex deck」を「zoroark ex」のデッキにしない）。同じ名前なら大会のデッキタイプを先に
      const deckEntries = [
        ...deckWordsEn.map((d) => ({ w: d.word, arch: d })),
        ...(opts.partners ? enNameList.map((n) => ({ w: n, arch: undefined })) : []),
      ].sort((x, y) => y.w.length - x.w.length || Number(!!y.arch) - Number(!!x.arch));
      for (const { w, arch } of deckEntries) {
        if (!q.includes(w)) continue;
        take(new RegExp(`${W(w)}\\s+(?:decks?|lists?|builds?|archetypes?)${END}`, "g"), () => {
          if (arch) {
            const one = arch.archs.length === 1 ? archById.get(arch.archs[0])! : undefined;
            add({ id: `deck:${arch.archs.join(",")}`, kind: "deck", archs: arch.archs, label: one ? `「${one.nameJa}」デッキ` : `「${arch.label}」のデッキ`, en: one ? `"${one.nameEn}" deck` : `${arch.labelEn} decks`, weight: 2 });
          } else {
            const cs = enNames.get(w)!;
            add(deckOfCond(cs));
          }
        });
      }
      // 「pairs with mewtwo ex」「synergy with ...」「pikachu ex partners」→ 相性のいいカード
      if (opts.partners) {
        for (const n of enNameList) {
          if (!q.includes(n)) continue;
          const re = new RegExp(
            `(?:(?<![a-z])(?:pairs?|paired|partners?|goes|go|works?|synergy|synergizes?|synergies|combos?|good|fits?|best|cards?|teams?)\\s+(?:well\\s+|nicely\\s+)?(?:with|for)\\s+${W(n)}|${W(n)}\\s+(?:partners?|synergy|synergies|combos?|support|teammates?))${END}`,
            "g",
          );
          take(re, () => {
            const cs = enNames.get(n)!;
            add({ id: `partner:${nameEnOf(cs)}`, kind: "partner", cards: cs.map((c) => c.id), label: `「${nameJaOf(cs)}」と相性がいい`, en: `Pairs with ${nameEnOf(cs)}`, weight: 2 });
          });
        }
      }
      take(new RegExp(`(?<![a-z])(?:(?:newest|latest|new|upcoming|unreleased)\\s+(?:cards?|sets?|packs?|expansions?)|upcoming|unreleased)${END}`, "g"), () => add(LATEST));
      for (const { s, en } of setNames) if (en.length >= 5 && q.includes(en)) take(new RegExp(`${W(en)}(?:\\s+(?:set|pack|expansion))?(?:\\s+cards?)?${END}`, "g"), () => add(setCond(s)));
      if (data.meta) take(new RegExp(`(?<![a-z])(?:meta|popular|tournaments?|competitive|top\\s+decks?|most\\s+used|commonly\\s+used|staples?|tier\\s*(?:1|one)|top\\s+tier|bdif)${END}`, "g"), () => add(META));
      // カード名
      for (const n of enNameList) {
        if (!q.includes(n)) continue;
        // タイプと同じ名前（Psychic）は、タイプを指す言い方のときは名前にしない
        const typeWord = TYPE_WORD_EN.some(([w]) => w === n);
        const re = typeWord ? `(?<!${TYPE_CTX_BEFORE_EN})${W(n)}(?!${TYPE_CTX_AFTER_EN})${END}` : `${W(n)}${END}`;
        take(new RegExp(re, "g"), () => add({ id: `name:${n}`, kind: "name", name: n, label: `名前「${nameJaOf(enNames.get(n)!)}」`, en: `Name "${nameEnOf(enNames.get(n)!)}"`, weight: 3 }));
      }
      // 「p energy」「2p」「weak to p」の1文字の p → psychic（超）。ほかの言葉と一緒に書いたときだけ。
      // カード名を読んだ後で広げるので、広げた psychic がサポート「サイキッカー」（Psychic）になることはない。
      // 「p」だけのときは、名前を打っている途中かもしれないのでそのまま
      q = q.replace(/(\d)([grwlpfdmc])(?![a-z0-9])/g, "$1 $2");
      // 名前を打っている途中（「team r」→ Team Rocket's …）のときは広げない
      const typingName = enNameList.some((n) => n.startsWith(q.trim()) || n.includes(` ${q.trim()}`));
      if (/\S\s+\S/.test(q.trim()) && !typingName) q = q.replace(/(?<![a-z0-9])([grwlpfdmc])(?![a-z0-9])/g, (_, l: string) => TYPE_ABBR_EN[l]);
      // 数値
      // 「highest hp」「max hp」「most damage」→ その数字の順に並べる
      take(new RegExp(`(?<![a-z])(?:highest|most|max(?:imum)?|biggest|largest|top)\\s*hp${END}|(?<![a-z])hp\\s*(?:max(?:imum)?|ranking)${END}|(?<![a-z])(?:sort(?:ed)?\\s+by|order\\s+by)\\s+hp${END}`, "g"), () => add(sortCond("hp", true)));
      take(new RegExp(`(?<![a-z])(?:lowest|least|min(?:imum)?|smallest)\\s*hp${END}`, "g"), () => add(sortCond("hp", false)));
      take(new RegExp(`(?<![a-z])(?:highest|most|max(?:imum)?|biggest|top)\\s*damage${END}|(?<![a-z])(?:strongest|hardest\\s+hitting)\\s+attacks?${END}|(?<![a-z])(?:sort(?:ed)?\\s+by|order\\s+by)\\s+damage${END}`, "g"), () => add(sortCond("damage", true)));
      // 「high hp」「low hp」→ HP130以上・HP60以下
      take(new RegExp(`(?<![a-z])(?:high|big|large|bulky|tanky)\\s*hp${END}|(?<![a-z])hp\\s+(?:is\\s+)?high${END}|(?<![a-z])(?:bulky|tanky)${END}`, "g"), () => add(hpCond("ge", 130)));
      take(new RegExp(`(?<![a-z])(?:low|small)\\s*hp${END}|(?<![a-z])hp\\s+(?:is\\s+)?low${END}`, "g"), () => add(hpCond("le", 60)));
      // 「non-ex」「not ex」→ ex以外（「ex pokemon」の辞書より先に）
      take(new RegExp(`(?<![a-z])(?:non|not|no)\\s*ex${END}`, "g"), () => add(condOf({ rule: "not_ex" }, 1, "non ex")));
      take(new RegExp(`(?<![a-z])hp\\s*(?:of\\s+)?${PRE_EN}(\\d+)${POST_EN}|(\\d+)\\s*hp${POST_EN}`, "g"), (m) => add(hpCond(opEn(m[1], m[3] ?? m[5]), +(m[2] ?? m[4]))));
      take(new RegExp(`(?:free|no|zero)\\s+retreat(?:\\s+cost)?${END}`, "g"), () => add(retreatCond("eq", 0)));
      take(new RegExp(`(?<![a-z])retreat(?:\\s+cost)?\\s+(?:of\\s+)?${PRE_EN}${N_EN}${POST_EN}|${N_EN}\\s+retreat(?:\\s+cost)?${POST_EN}`, "g"), (m) =>
        add(retreatCond(opEn(m[1], m[3] ?? m[5]), numEn(m[2] ?? m[4]))),
      );
      take(new RegExp(`${PRE_EN}(\\d+)\\s*(?:damage|dmg)${POST_EN}|(?<![a-z])(?:damage|dmg|deals?|does)\\s+(?:of\\s+)?${PRE_EN}(\\d+)${POST_EN}`, "g"), (m) =>
        add(damageCond(opEn(m[1] ?? m[4], m[3] ?? m[6], "ge"), +(m[2] ?? m[5]))),
      );
      take(new RegExp(`(?<![a-z])weak(?:ness)?\\s+(?:to\\s+|is\\s+|against\\s+)?(${TYPE_RE_EN})${END}`, "g"), (m) => add(weakCond(typeOfEn(m[1]))));
      take(new RegExp(`(?<![a-z])(?:ohko|one\\s+hit\\s+(?:ko|knock\\s*out)|one\\s+shot|one\\s+hit)${END}`, "g"), () => add(OHKO));
      take(new RegExp(`(?:(?<![a-z])(?:any|colorless)\\s+energy\\s+only|(?<![a-z])only\\s+colorless(?:\\s+energy)?|(?<![a-z])any\\s+(?:type\\s+of\\s+)?energy)${END}`, "g"), () => add(COLORLESS_ONLY));
      // 「2 psychic attack」は数を先に読む（psychic 2つのワザ）
      take(new RegExp(`${N_EN}\\s+(${TYPE_RE_EN})(?:\\s+energy|\\s+energies)?${END}|(?<![a-z])(${TYPE_RE_EN})\\s+energy\\s*x?\\s*${N_EN}${END}`, "g"), (m) =>
        add(costCond(typeOfEn(m[2] ?? m[3]), numEn(m[1] ?? m[4]))),
      );
      take(new RegExp(`(?<![a-z])(${TYPE_RE_EN})(?:\\s+energy)?\\s+attacks?${END}|(?<![a-z])attacks?\\s+(?:using|with|costing|that\\s+costs?|that\\s+uses?)\\s+(?:only\\s+)?(${TYPE_RE_EN})(?:\\s+energy)?${END}`, "g"), (m) =>
        add(attackTypeCond(typeOfEn(m[1] ?? m[2]))),
      );
      take(new RegExp(`${PRE_EN}${N_EN}\\s+(?:energy|energies|cost)${POST_EN}${END}|(?<![a-z])costs?\\s+${PRE_EN}${N_EN}${POST_EN}${END}`, "g"), (m) =>
        add(costTotalCond(opEn(m[1] ?? m[4], m[3] ?? m[6], "le"), numEn(m[2] ?? m[5]))),
      );
      take(new RegExp(`(?<![a-z])(?:fast|quick|speedy|cheap)(?:\\s+(?:attackers?|attacks?|starts?|starters?))?${END}`, "g"), () => add(FAST));
      // 表現辞書。語尾の変化（searches・healing・shrinks）も許す
      for (const k of lexEnList) {
        if (!q.includes(k.split(" ")[0])) continue;
        take(new RegExp(`(?<![a-z0-9])${k.split(" ").map((w) => esc(w) + INFLECT).join("\\s+")}${END}`, "g"), () => {
          for (const e of lexEn.get(k)!) add(condOf(e.target, e.weight, k));
        });
      }
      // ローマ字の日本語（hakase → 博士の研究、dakurai → ダークライ、monomane musume → モノマネむすめ）。
      // 続けて書いた単語もつなげて試す。表現辞書にぴったり当たればそれ、なければカード名の一部として探す
      {
        const words = [...q.matchAll(/(?<![a-z0-9])[a-z]+(?![a-z0-9])/g)].map((m) => m[0]);
        for (let i = 0; i < words.length; ) {
          let used = 0;
          for (let n = Math.min(3, words.length - i); n >= 1 && !used; n--) {
            const ws = words.slice(i, i + n);
            if (n === 1 && (ws[0].length < 3 || STOP_EN.has(ws[0]))) continue;
            const key = looseRomaji(ws.join(""));
            if (key.length < 3) continue;
            const lex = romajiLex.get(key);
            if (lex) {
              for (const e of lex) add(condOf(e.target, e.weight, ws.join(" ")));
              used = n;
            }
            // 表現辞書に当たっても、長めの言葉ならカード名も探す（monomane → 「コピー」の効果とモノマネむすめ）
            if (!lex || key.length >= 6) {
              const cards = [...romajiNames]
                .filter(([k]) => k.includes(key))
                .flatMap(([, cs]) => cs)
                .sort((x, y) => (usage[y.id] ?? 0) - (usage[x.id] ?? 0));
              if (cards.length && (!lex || cards.length <= 6)) {
                const ja = [...new Set(cards.map((c) => c.nameJa))];
                const en = [...new Set(cards.map((c) => c.nameEn))];
                const typed = ws.join(" ");
                add({
                  id: `name:romaji:${key}`, kind: "name", name: key, ids: cards.map((c) => c.id), weight: 3,
                  label: `「${typed}」→ ${ja.slice(0, 2).join("・")}${ja.length > 2 ? " など" : ""}`,
                  en: `"${typed}" → ${en.slice(0, 2).join(", ")}${en.length > 2 ? " …" : ""}`,
                });
                used = n;
              }
            }
            if (used) take(new RegExp(`(?<![a-z0-9])${ws.join("\\s+")}(?![a-z0-9])`), () => {});
          }
          i += used || 1;
        }
      }
      // 残りの英単語は全文検索語に
      take(/(?<![a-z0-9])[a-z][a-z0-9]*(?![a-z0-9])/g, (m) => {
        if (m[0].length >= 3 && !STOP_EN.has(m[0])) add(textCond(m[0]));
      });
    }

    // 英語のワザ名・特性名だけの検索（「vine whip」）
    if (effectNamesEn.has(q.trim()) && !lexEn.has(q.trim()) && !enNames.has(q.trim())) {
      add(effectCond(q.trim(), effectNamesEn.get(q.trim())!));
      q = "";
    }
    // 0. 実際の使われ方（英語より先に読む。「メガリザードンYex」「イエッサンex（メス）」の英字を英語として読まないように）
    // 名前は、空白（「カプ・テテフ」「オドリドリ（めらめら）」の記号は空白になる）があってもなくても当てる
    const flat = q.replace(/ /g, "");
    const spaced = (w: string) => [...w.replace(/ /g, "")].map(esc).join("\\s*");
    //   「メガルカリオexデッキ」「ルカリオのデッキ」 → 大会のデッキタイプに入っているカード。
    //   大会のデッキタイプに無いカード（「ピカチュウexデッキ」「ナッシーのデッキ」）は、そのカードと進化ライン＋相性のいいカード。
    //   長い名前から当てる（「ヒスイゾロアークexデッキ」を「ゾロアークex」のデッキにしない）。同じ名前なら大会のデッキタイプを先に
    const deckEntries = [
      ...deckWords.map((d) => ({ w: d.word, arch: d })),
      ...(opts.partners ? partnerNames.map((n) => ({ w: n, arch: undefined })) : []),
    ].sort((x, y) => y.w.length - x.w.length || Number(!!y.arch) - Number(!!x.arch));
    for (const { w, arch } of deckEntries) {
      if (!flat.includes(w)) continue;
      take(new RegExp(`${spaced(w)}\\s*(?:の)?(?:でつき|型|がた)`, "g"), () => {
        if (arch) {
          const one = arch.archs.length === 1 ? archById.get(arch.archs[0])! : undefined;
          const label = one ? `「${one.nameJa}」デッキ` : `「${arch.label}」のデッキ`;
          const en = one ? `"${one.nameEn}" deck` : `${arch.labelEn} decks`;
          add({ id: `deck:${arch.archs.join(",")}`, kind: "deck", archs: arch.archs, label, en, weight: 2 });
        } else {
          const cs = cardsByName.get(w)!;
          add(deckOfCond(cs));
        }
      });
    }
    //   「ミライドンexと相性がいい」「レアコイルと組める」「ピカチュウexと組みたい」 → 相性のいいカード
    if (opts.partners) {
      for (const n of partnerNames) {
        if (!flat.includes(n)) continue;
        take(new RegExp(`${spaced(n)}\\s*(?:(?:と|との|に)(?:の)?\\s*(?:相性|あいしよう|しなじ|一緒|いつしよ|組み合わせ|くみあわせ|組(?:め|む|みたい)|く(?:め|む|みたい)|合う|あう|合わせ|あわせ)|(?:の)?(?:相性|あいしよう|しなじ|相方|あいかた|ぱとな|相棒|あいぼう))(?:が|の)?(?:いい|良い|よい|ある|抜群|ばつぐん)?`, "g"), () => {
          const cs = cardsByName.get(n)!;
          add({ id: `partner:${nameEnOf(cs)}`, kind: "partner", cards: cs.map((c) => c.id), label: `「${nameJaOf(cs)}」と相性がいい`, en: `Pairs with ${nameEnOf(cs)}`, weight: 2 });
        });
      }
    }
    //   「大会でよく使われる」「環境で人気」「採用率が高い」 → 大会での採用率
    //   「最新のカード」「新カード」「実装予定のカード」「新弾」 → 最新のカード
    take(/(?:最新|さいしん|新(?:しい)?|あたらしい)(?:の)?(?:かど|ぱつく|弾|だん)|新弾|(?:実装予定|じつそうよてい|未実装|みじつそう)(?:の)?(?:かど)?/g, () => add(LATEST));
    //   「デュアルフュージョン」「最強の遺伝子のカード」 → そのパックのカード
    for (const { s, ja } of setNames)
      if (ja.length >= 3 && flat.includes(ja)) take(new RegExp(`${spaced(ja)}(?:\\s*(?:の)?\\s*(?:ぱつく|弾|だん)?(?:の)?(?:かど)?)`, "g"), () => add(setCond(s)));
    if (data.meta) {
      take(/(?:大会|環境|めたげむ)(?:で|に|の)?(?:よく)?(?:使われ(?:る|て(?:いる|る)?)|つかわれ(?:る|て(?:いる|る)?)|採用され(?:る|て(?:いる|る)?)|入(?:る|つて(?:いる|る)?)|はい(?:る|つて(?:いる|る)?)|人気|にんき|流行|はやり|定番|ていばん)?|(?:採用率|使用率)(?:が|の)?(?:高い|たかい)?/g, () => {
        add(META);
      });
    }

    // 英語の検索文（アルファベットが3文字以上続くときだけ）
    if (/[a-z]{3,}/.test(q) || /(?<![a-z0-9])\d+\s*[grwlpfdmc](?![a-z0-9])/.test(q) || /(?<![a-z0-9])(?:s|st|stg)[12](?![a-z0-9])/.test(q)) parseEn(); // 「2p」（超2つ）・「s1」（1進化）も英語として読む

    // 「回復しながら攻撃」の「しながら」は、ただのつなぎ
    take(/しながら/g, () => {});
    // 「ポケモンをトラッシュ」「自分のポケモンを捨てる」だけ → 自分のベンチ（ポケモン）をトラッシュする効果。
    // 「ポケモンをトラッシュから〜」（回収）は辞書のほうで読む
    take(/(?:自分の)?ぽけもんを(?:とらつしゆ|捨て)(?:する|できる|る)?(?!\s*(?:から|に|の))/g, () => add(condOf({ tag: "drawback.discard_bench" }, 1, "ポケモンをトラッシュ")));
    // 「毎ターン使える特性」→ 自分の番に1回使える特性（常時はたらく特性ではなく、使うもの）
    take(/(?:毎たん|まいたん|毎番|毎回|毎ターン)(?:に)?(?:使える|つかえる|使う|つかう|発動できる)?/g, () =>
      add({ id: "text:番に1回", kind: "text", term: normalize("番に1回").replace(/ /g, ""), label: "毎ターン使える（番に1回）", en: "Usable every turn", weight: 0.6, read: true }),
    );
    // 「HP最大のポケモン」「いちばんHPが高い」「HPが高い順」→ HPの順に並べる。「HP」だけのときも
    {
      const BEST = "(?:一番|いちばん|最も|もつとも)";
      const HIGH = "(?:高い|たかい|多い|おおい|大きい|おおきい)";
      const LOW = "(?:低い|ひくい|少ない|すくない|小さい|ちいさい)";
      const HP = "(?:hp|体力|たいりよく)";
      take(new RegExp(`${BEST}\\s*${HP}(?:が|の)?${HIGH}|${HP}(?:が|の)?\\s*(?:${BEST}${HIGH}|最大|さいだい|最高|さいこう|max|まつくす|${HIGH}順|順)|${HP}(?:が|の)?(?:${BEST})?${HIGH}(?:もの|やつ)?順`, "g"), () => add(sortCond("hp", true)));
      take(new RegExp(`${BEST}\\s*${HP}(?:が|の)?${LOW}|${HP}(?:が|の)?\\s*(?:${BEST}${LOW}|最小|さいしよう|最低|さいてい|${LOW}順)`, "g"), () => add(sortCond("hp", false)));
      const DMG = "(?:だめじ|火力|かりよく|打点|だてん|威力|いりよく|攻撃力|こうげきりよく)";
      take(new RegExp(`${BEST}\\s*${DMG}(?:が|の)?${HIGH}|${DMG}(?:が|の)?\\s*(?:${BEST}${HIGH}|最大|さいだい|最高|さいこう|${HIGH}順)|${BEST}\\s*(?:強い|つよい)(?:わざ|技)`, "g"), () => add(sortCond("damage", true)));
      if (/^\s*(?:hp|体力)\s*$/.test(q)) take(/hp|体力/g, () => add(sortCond("hp", true)));
      // 「火力」「攻撃力」だけ → ダメージの大きい順
      if (/^\s*(?:火力|かりよく|攻撃力|こうげきりよく|打点|だてん|威力|いりよく)\s*$/.test(q)) take(/.+/g, () => add(sortCond("damage", true)));
    }
    // 「団」だけ → ロケット団（「ロケット団」まで打ちきらないとき）
    if (/^\s*団\s*$/.test(q)) take(/団/g, () => add(condOf({ group: "team_rocket" }, 1, "団")));
    // 「ちょう」だけ（ひらがなで打った「超」）→ 超タイプ。「ちょうはつ」などの一部では読まない
    take(/(?<![ぁ-ん])ちよう(?:たいぷ|えね)?(?![ぁ-ん])/g, () => add(condOf({ type: "psychic" }, 1, "ちょう")));
    // 「HPが高い」「HPが低い」→ HP130以上・HP60以下
    take(/(?:hp|体力)(?:が|の)?(?:高い|たかい|多い|おおい|高め|たかめ)/g, () => add(hpCond("ge", 130)));
    take(/(?:hp|体力)(?:が|の)?(?:低い|ひくい|少ない|すくない|低め|ひくめ)/g, () => add(hpCond("le", 60)));

    // 1. 数値パターン
    take(new RegExp(`(?:にげる|逃げる|にげ|逃げ)(?:ための)?(?:えね|こすと|えねるぎ)?(?:が|は)?(\\d+)(?:個|こ|つ)?${CMP}`, "g"), (m) => {
      const op = opOf(m[2]);
      add(retreatCond(op, +m[1]));
    });
    take(new RegExp(`(?:hp|体力)(?:が|は)?(\\d+)${CMP}|(\\d+)hp${CMP}`, "g"), (m) => {
      const n = +(m[1] ?? m[3]);
      const op = opOf(m[2] ?? m[4]);
      add(hpCond(op, n));
    });
    take(new RegExp(`(\\d+)(?:だめじ|だめ|点)${CMP}|(?:火力|打点|だめじ)(?:が|は)?(\\d+)${CMP}`, "g"), (m) => {
      const n = +(m[1] ?? m[3]);
      const op = opOf(m[2] ?? m[4]) === "eq" ? "ge" : opOf(m[2] ?? m[4]);
      add(damageCond(op, n));
    });
    take(new RegExp(`弱点(?:が|は)?(${TYPE_RE})`, "g"), (m) => {
      const t = typeOf(m[1]);
      add(weakCond(t));
    });
    // 攻略記事でよく使われる言い方: 「ワンパン」は大ダメージ、「速攻」は軽いワザ
    take(/(?:わんぱん|わんぱんち)(?:できる|で(?:きる)?|する|級)?/g, () => {
      add(OHKO);
    });
    // 「アグロ」: 序盤から少ないエネで大きく殴るデッキ（攻略記事の呼び方）→ 2エネ以下で70ダメージ以上のワザを持つ、たね・1進化の ex
    take(/あぐろ(?:でつき|型|系|向き|むき)?/g, () => {
      add(costTotalCond("le", 2));
      add(baseDamageCond("ge", 70));
      add({ id: "rule:any_ex", kind: "rule", value: "any_ex", label: "ex", en: "ex" });
      add({ id: "stage:basic", kind: "stage", value: "basic", label: STAGE_JA.basic, en: STAGE_EN.basic });
      add({ id: "stage:stage1", kind: "stage", value: "stage1", label: STAGE_JA.stage1, en: STAGE_EN.stage1 });
    });
    take(/速攻(?:で(?:きる)?|する|型)?/g, () => {
      add(FAST);
    });
    let typedSum = 0;
    let typedSeen = false;
    take(new RegExp(`(${TYPE_RE})(?:えね)?(?:が|を)?(\\d+)(?:個|こ|つ|枚)?`, "g"), (m) => {
      const t = typeOf(m[1]);
      if (t !== "colorless") {
        typedSum += +m[2];
        typedSeen = true;
      }
      add(costCond(t, +m[2]));
    });
    // 「残りは無色」「あとは無色エネのワザ」（後ろの「エネ」「わざ」まで含めて読む。「無色わざ」より先に）
    take(/(?:あとは|あと|残りは|残り|のこりは|ほかは|他は)無(?:色(?:えね)?(?:の)?(?:わざ|技)?|(?= |$))/g, () => {
      add({ id: "costTyped", kind: "costTyped", n: typedSum, label: typedSeen ? "残りは無色" : "無色だけ", en: typedSeen ? "Rest Colorless" : "Colorless only" });
    });
    // 「無色エネと超エネを使うワザ」「超と無色のワザ」→ 1つのワザで、どのエネも使う（無色も「無色だけ」ではなく、含むもの）
    {
      const T = `(?:${TYPE_RE})(?:えね)?`;
      const LIST = `${T}(?:\\s*(?:と|や|か|\\s)\\s*${T})+`;
      take(new RegExp(`${LIST}(?:を|が)?\\s*(?:(?:含む|ふくむ|含んだ|ふくんだ|使う|つかう|入った|はいつた|入る|はいる)(?:の)?|の|で(?:使える|つかえる|打てる|撃てる)(?:の)?)?\\s*(?:わざ|技)`, "g"), (m) => {
        for (const t of m[0].match(new RegExp(TYPE_RE, "g")) ?? []) add(costHasCond(typeOf(t)));
      });
    }
    // 「無色エネを含む技」「水エネを使う技」（空白をはさんでも）→ そのタイプのエネを1つ以上使うワザ（無色も「無色だけ」ではなく、含むもの）
    take(new RegExp(`(${TYPE_RE})(?:えね)?(?:を|が)?\\s*(?:含む|ふくむ|含んだ|ふくんだ|使う|つかう|入った|はいつた|入る|はいる)(?:の)?\\s*(?:わざ|技)`, "g"), (m) => {
      add(costHasCond(typeOf(m[1])));
    });
    // 「無色技」「水エネのワザ」「無色エネで使えるワザ」→ ワザに要るエネのタイプ。
    // ポケモン自身のタイプ（「水ポケモン」）とは別の条件にするので、一緒に書けば両方で絞り込める
    let colorlessWaza = false;
    take(new RegExp(`(${TYPE_RE})(?:えね)?(?:の|で(?:使える|つかえる|打てる|撃てる)(?:の)?)?(?:わざ|技)`, "g"), (m) => {
      const t = typeOf(m[1]);
      if (t === "colorless") colorlessWaza = true;
      add(attackTypeCond(t));
    });
    // 「無色わざ 超わざ」のように、ほかのタイプのワザと一緒に書いた「無色わざ」は「無色だけ」ではなく、無色エネも使うワザ
    if (colorlessWaza && conds.some((c) => c.kind === "costHas" && c.type !== "colorless")) {
      const i = conds.findIndex((c) => c.id === COLORLESS_ONLY.id);
      if (i >= 0) conds.splice(i, 1, costHasCond("colorless"));
    }
    take(/(?:どのえねでも|どんなえねでも|なんのえねでも|無色だけ|無色のみ|無色えねだけ)/g, () => {
      add(COLORLESS_ONLY);
    });
    // 「超エネ」だけ（後ろに何も続かない）→ そのタイプ。「エネ」を読めなかった言葉に残さない
    take(new RegExp(`(${TYPE_RE})えね(?=\\s|$)`, "g"), (m) => add(condOf({ type: typeOf(m[1]) }, 1, m[0])));
    take(new RegExp(`(?:えね|こすと)(\\d+)(?:個|こ|つ)?${CMP}|(\\d+)(?:個|こ|つ)?(?:の)?えね(?:で|が)?${CMP}`, "g"), (m) => {
      const n = +(m[1] ?? m[3]);
      const raw = m[2] ?? m[4];
      const op: Op = !raw ? "le" : opOf(raw);
      add(costTotalCond(op, n));
    });

    // 「ノーダメージ」は正規化すると「のだめじ」になり「〜のダメージ」と区別できないので、言葉の頭にあるときだけ読み替える
    q = q.replace(/(^|\s)のだめじ/g, "$1だめじを受けない");

    // 1.5 「トラッシュから ポケモン」「山札の グッズ」「サポート トラッシュから」のように、どこから・何を が
    //     空白で分かれていても、つなげて1つの言葉として辞書に当てる（「トラッシュからポケモン」→ トラッシュからポケモンを回収）
    {
      const SRC = "(とらつしゆ|ぼち|墓地|捨て札|すてふだ|山札|やまふだ|でつき)";
      const WHAT = "(たねぽけもん|ぽけもんのどうぐ|ぽけもん|たね|ぐつず|あいてむ|さぽと|どうぐ|すたじあむ|とれなず|えね)";
      q = q.replace(new RegExp(`${SRC}(?:から|の)?\\s+${WHAT}`, "g"), (_, src: string, what: string) => `${src}から${what}`);
      q = q.replace(new RegExp(`${WHAT}(?:を)?\\s+${SRC}(?:から|の)?`, "g"), (_, what: string, src: string) => `${src}から${what}`);
    }

    // 2. カード名 → 表現辞書（最長一致）
    const qAll = q.replace(/ /g, ""); // 4. のゆるい読み取りに使う（空白は関係なく、文全体で見る）
    const segments = q.split(" ").filter(Boolean);
    const rest: string[] = [];
    for (let seg of segments) {
      // ワザ名・特性名とぴったり同じ言葉（カード名と同じもの・辞書の言葉「ほのお」「かみなり」は、これまでどおり読む）
      const eff = effectNames.get(seg);
      if (eff && !cardsByName.has(seg) && !lex.has(seg)) {
        add(effectCond(seg, eff));
        continue;
      }
      // 2文字のカード名（「パモ」「ハラ」「ネモ」）: 言葉まるごとがカード名と同じなら、その名前で探す（助詞「も」「ら」として削られないように）
      if ([...seg].length === 2 && cardsByName.has(seg) && !lex.has(seg)) {
        add({ id: `name:${seg}`, kind: "name", name: seg, label: `名前「${nameJaOf(cardsByName.get(seg)!)}」`, en: `Name "${nameEnOf(cardsByName.get(seg)!)}"`, weight: 3 });
        continue;
      }
      // 打ちかけのワザ名・特性名（「きらめくお」→ きらめくおくりもの）: 4文字以上で、ワザ・特性の名前の頭と同じ。
      // カード名の一部・辞書の言葉で始まるもの（「ほのおの」）は、これまでどおり読む
      if ([...seg].length >= 4 && !lex.has(seg) && !cardNameKeys.some((n) => n.includes(seg)) && !lexKeys.some((k) => k.length >= 3 && seg.startsWith(k))) {
        const keys = [...effectNames.keys()].filter((k) => k.startsWith(seg) && k !== seg);
        if (keys.length && keys.length <= 8) {
          const ids = [...new Set(keys.flatMap((k) => effectNames.get(k)!.ids))];
          add({ id: `effect:${seg}`, kind: "name", name: seg, ids, weight: 3, label: `ワザ・特性の名前に「${seg}」`, en: `Attack/Ability name contains "${seg}"` });
          continue;
        }
      }
      for (const n of names) {
        if (seg.includes(n)) {
          const cs = cardsByName.get(n);
          add({ id: `name:${n}`, kind: "name", name: n, label: `名前「${cs ? nameJaOf(cs) : n}」`, en: `Name "${cs ? nameEnOf(cs) : n}"`, weight: 3 });
          seg = seg.split(n).join(" ");
        }
      }
      for (const part of seg.split(" ").filter(Boolean)) {
        let i = 0;
        let buf = "";
        while (i < part.length) {
          let hit: string | undefined;
          for (let len = Math.min(maxLen, part.length - i); len >= 1; len--) {
            const sub = part.slice(i, i + len);
            if (lex.has(sub)) {
              hit = sub;
              break;
            }
          }
          if (!hit) {
            buf += part[i++];
            continue;
          }
          if (buf) rest.push(buf);
          buf = "";
          for (const e of lex.get(hit)!) add({ ...condOf(e.target, e.weight, hit), ...(hit.length >= 2 ? { word: hit } : {}) });
          i += hit.length;
        }
        if (buf) rest.push(buf);
      }
    }

    // 3. 残りは全文検索語に。ただし「相手」「使える」「から」のように多くのカード（15%超）に出てくる言葉は、
    //    ほかに条件があるなら使わない（それだけで数百枚に広がったり、関係ない絞り込みになったりする）
    const common = (term: string) => {
      let n = dfCache.get(term);
      if (n === undefined) {
        n = 0;
        for (const h of haystack.values()) if (h.ja.includes(term)) n++;
        dfCache.set(term, n);
      }
      return n > data.cards.length * 0.15;
    };
    const hasOther = conds.length > 0 || rest.length > 1;
    for (const r of rest) {
      // 「とらっしゅ」「でっき」「にげる」のように、助詞と同じ字で始まる言葉は、頭を削らない
      let term = r;
      for (let m: RegExpMatchArray | null; !PROTECT.test(term) && (m = term.match(FILLER_LEAD_ONE)); ) term = term.slice(m[0].length);
      term = term.replace(FILLER_TAIL, "");
      if (term.length >= 2 && !(hasOther && common(term))) add(textCond(term));
    }

    // 4. ゆるい読み取り: 検索文と辞書の言い回しを概念の組にして比べ、語順・助詞・活用・挟まった言葉が違っても当てる
    //    （「グッズをトラッシュから拾ってくる」→ トラッシュからグッズを回収）。取りすぎないよう、次のどれかのときだけ足す:
    //      ・辞書で当たったタグの言い回しを全部ふくむ、もっと大きな言い回し（そのタグは置きかえる。
    //        「逃げるためのエネを減らす」→「逃げる」「エネを減らす」より「にげるエネが減る」）
    //      ・辞書で当たらず全文検索語が残った ・タグが1つも当たらなかった
    //      ・種類の言葉（グッズ・サポート…）が「何を」として使われている（「どこから」か「何をする」が一緒にある）
    {
      const tagConds = () => conds.filter((c): c is Extract<Cond, { kind: "tag" }> => c.kind === "tag");
      const hadText = conds.some((c) => c.kind === "text");
      // 種類の言葉が「何を」として使われているか（「サポートを〜」「トラッシュからサポート」「トラッシュのサポート」）。
      // 「〜を回収するサポート」のように最後に付いているのは、種類の絞り込み
      const asObj = (concept: string) =>
        kindWordsOf(concept).some((w) => qAll.includes(`${w}を`) || qAll.includes(`から${w}`) || qAll.includes(`の${w}`) || qAll.includes(`${w}が`));
      const added: Set<string>[] = [];
      // 言い回しを詳しくする概念か: 添え物（相手・手札…）は数えない。種類の言葉は「何を」として使われているときだけ
      const adds = (x: string) => (KINDS.has(x) ? asObj(x) : !GENERIC.has(x));
      for (const sig of matchSignatures(signatures, conceptsOf(qAll))) {
        const have = tagConds();
        if (have.some((t) => t.tag === sig.tag || t.tag.startsWith(`${sig.tag}.`))) continue; // 同じか、もっと詳しいタグがもう当たっている
        // この言い回しに入りきらない（残る）タグの言葉でもう使われた概念。同じ言葉を2つの読み取りに使い回さない
        const remaining = have.filter((t) => !(t.word && subset(conceptsOf(t.word), sig.concepts)));
        const usedElsewhere = new Set(remaining.flatMap((t) => (t.word ? [...conceptsOf(t.word)] : [])));
        // 辞書で当たったタグのうち、この言い回しの一部でしかないもの（言葉の概念がこの組より小さく、すっぽり入る）
        const subsumed = have.filter((t) => {
          const cs = t.word ? conceptsOf(t.word) : new Set<string>();
          // 増えた概念が「相手」「手札」のような添え物だけなら、詳しくなったとは言えない
          return cs.size > 0 && subset(cs, sig.concepts) && [...sig.concepts].some((x) => !cs.has(x) && !usedElsewhere.has(x) && adds(x));
        });
        const doing = [...sig.concepts].some((x) => ACTIONS.has(x) || SOURCES.has(x));
        const kindConcepts = new Set(conds.flatMap((c) => (c.kind === "cardKind" && c.word ? [...conceptsOf(c.word)] : [])));
        const asObject = doing && [...sig.concepts].some((x) => KINDS.has(x) && kindConcepts.has(x) && asObj(x));
        // 同じ系統（energy.accel など）のタグが辞書でもう当たっているなら、言い回しをはっきり広げるときだけ
        // すでに当たった親タグを、検索文にある別の言葉（「グッズ」など）で詳しくできるなら、親を子に置きかえる
        const parent = have.find((t) => sig.tag.startsWith(`${t.tag}.`));
        if (parent && !subsumed.includes(parent)) {
          const ps = parent.word ? conceptsOf(parent.word) : new Set<string>();
          if ([...sig.concepts].some((x) => !ps.has(x) && !usedElsewhere.has(x) && adds(x))) subsumed.push(parent);
        }
        const family = sig.tag.split(".").slice(0, 2).join(".");
        const sibling = have.some((t) => !subsumed.includes(t) && t.tag.split(".").slice(0, 2).join(".") === family);
        if (!subsumed.length && (sibling || (!asObject && !hadText && have.length))) continue;
        for (const t of subsumed) conds.splice(conds.indexOf(t), 1);
        add({ id: `tag:${sig.tag}`, kind: "tag", tag: sig.tag, label: tagJa.get(sig.tag) ?? sig.tag, en: tagEn.get(sig.tag) ?? sig.tag, weight: sig.weight * 0.9 });
        added.push(sig.concepts);
      }
      // 辞書で当たったタグどうしでも、ほかのタグの言葉にすっぽり入る小さい言葉のタグは外す
      // （「相手のバトルポケモンを入れ替えさせる」→「入れ替え」（自分の入れ替え）は「相手を入れ替えさせる」の一部）
      for (const t of tagConds()) {
        const cs = t.word ? conceptsOf(t.word) : new Set<string>();
        if (!cs.size) continue;
        const bigger = tagConds().some((o) => {
          if (o === t || !o.word || o.word === t.word) return false;
          const os = conceptsOf(o.word);
          return subset(cs, os) && [...os].some((x) => !cs.has(x) && adds(x));
        });
        if (bigger) conds.splice(conds.indexOf(t), 1);
      }
      // タグが当たったら、それで説明がつく全文検索語・「何を」として使われた種類の言葉・意味のない言葉（したい・くれる）は外す
      const tags = tagConds();
      if (tags.length) {
        const used = widen([...added.flatMap((cs) => [...cs]), ...tags.flatMap((t) => (t.word ? [...conceptsOf(t.word)] : []))]);
        for (let i = conds.length - 1; i >= 0; i--) {
          const c = conds[i];
          if (c.kind === "text" && !c.read) {
            const cs = conceptsOf(c.term);
            if (cs.size ? [...cs].every((x) => used.has(x) || GENERIC.has(x)) : c.term.length <= 4) {
              conds.splice(i, 1);
              // 意味の分からない短い言葉や、読めた言葉の残り（「相手をねむらせて」→「ねむらせ」）は、読めなかった言葉として残す
              dropped.push(...leftover(c.term));
            }
          } else if (c.kind === "cardKind" && c.word) {
            // 「ポケモンを入れ替える」「グッズを拾う」: 種類の言葉が「何を」として使われているなら、種類の絞り込みではない
            if ([...conceptsOf(c.word)].some((x) => KINDS.has(x) && asObj(x))) conds.splice(i, 1);
          }
        }
      }
    }

    // 「トラッシュの枚数で変わる」→「トラッシュの枚数」と「（条件で）変わる」のように、別々の言葉から親子のタグが出たら、
    // 広い親のタグ（多くのカードに付いている）は外す。子のタグだけで十分に絞れる。
    // 1つの言葉が親子の両方に当たるとき（「手札を減らす」→ 手札干渉・手札を山札にもどさせる）は、わざとなので残す
    const tags = conds.filter((c): c is Extract<Cond, { kind: "tag" }> => c.kind === "tag");
    const out = conds.filter((c) => c.kind !== "tag" || !tags.some((d) => d.tag.startsWith(`${c.tag}.`) && d.word !== c.word));
    // 「psychic」だけ: サポート「サイキッカー」（Psychic）を先頭に、続けて超タイプのカードを出す
    for (const c of out) {
      if (c.kind !== "name" || c.ids) continue;
      const t = TYPE_WORD_EN.find(([w]) => w === c.name)?.[1];
      if (!t || out.some((d) => d.kind === "type")) continue;
      c.pin = true;
      out.push(condOf({ type: t }, 1, c.name));
      break;
    }
    // 「相手の山札」だけが残ったとき: 相手の山札にふれる効果（見る・トラッシュする・戻す）。言葉のまま文から探すが、読めた言葉として扱う
    for (const [i, c] of out.entries())
      if (c.kind === "text" && /^相手の(?:山札|やまふだ|でつき)$/.test(c.term))
        out[i] = { ...c, term: "相手の山札", label: "「相手の山札」にふれる", en: "Affects opponent's deck", read: true };
    // 打ちかけ・省いた名前（「げっこう」「タケル」「ボール」「博士」「りゅうせい」）: 読めずに残った言葉が、
    // 空白で区切った言葉まるごとで、カード名やワザ・特性の名前の一部なら、その名前で探す
    for (const c of [...out]) {
      if (c.kind !== "text" || c.read || c.term.length < 2 || /^[a-z0-9]+$/.test(c.term)) continue;
      // 助詞として削られた頭・お尻（「にじいろ」の「に」）も戻して、空白で区切った言葉まるごとで見る
      const t = segments.find((sg) => sg.includes(c.term) && sg.length <= c.term.length + 2);
      // 辞書の言葉の頭（「エネ」「ダメージ」）は、名前の一部としては読まない
      if (!t || (/^[ぁ-ん]+$/.test(t) && lexKeys.some((k) => k.startsWith(t)))) continue;
      if (cardNameKeys.some((n) => n.includes(t))) {
        out.splice(out.indexOf(c), 1, { id: `name:${t}`, kind: "name", name: t, label: `名前に「${t}」`, en: `Name contains "${t}"`, weight: 3 });
        continue;
      }
      const effKeys = [...effectNames.keys()].filter((k) => k.includes(t));
      if (effKeys.length && effKeys.length <= 8) {
        const ids = [...new Set(effKeys.flatMap((k) => effectNames.get(k)!.ids))];
        out.splice(out.indexOf(c), 1, { id: `effect:${t}`, kind: "name", name: t, ids, weight: 3, label: `ワザ・特性の名前に「${t}」`, en: `Attack/Ability name contains "${t}"` });
        continue;
      }
      // 濁点を付けわすれた・1文字打ちまちがえた名前（「くらじお」→ グラジオ、「しざりざー」→ シザリガー）。名前の頭と比べる
      //   濁点ちがいは3文字から、1文字の打ちまちがいは4文字から（短い言葉は別の名前に当たりやすい）
      if (!/^[ぁ-ん]+$/.test(t) || t.length < 3) continue;
      const st = seion(t);
      let fuzzy = seionNames.filter(([k]) => k.includes(st));
      if (!fuzzy.length && t.length >= 4) fuzzy = seionNames.filter(([k]) => [-1, 0, 1].some((d) => near(st, k.slice(0, st.length + d))));
      const cs = [...new Set(fuzzy.flatMap(([, x]) => x))];
      const ja = [...new Set(cs.map((x) => x.nameJa.replace(/（[^）]*）/g, "")))];
      if (cs.length && ja.length <= 4) {
        const en = [...new Set(cs.map((x) => x.nameEn))];
        out.splice(out.indexOf(c), 1, {
          id: `name:fuzzy:${t}`, kind: "name", name: t, ids: cs.map((x) => x.id), weight: 3,
          label: `「${t}」→ ${ja.slice(0, 2).join("・")}${ja.length > 2 ? " など" : ""}`, en: `"${t}" → ${en.slice(0, 2).join(", ")}${en.length > 2 ? " …" : ""}`,
        });
      }
    }
    // 「カイリュー タケルライコ デッキ」: デッキの言葉の前に並んだほかのカード名も、そのデッキのカードとしてまとめる
    {
      const di = out.findIndex((c) => c.kind === "partner" && c.deck);
      const named = out.filter((c): c is Extract<Cond, { kind: "name" }> => c.kind === "name" && !c.ids);
      if (di >= 0 && named.length) {
        const deckC = out[di] as Extract<Cond, { kind: "partner" }>;
        const extra = named.flatMap((n) => cardsByName.get(n.name) ?? data.cards.filter((c) => haystack.get(c.id)!.name.includes(n.name)));
        if (extra.length) {
          const cs = [...new Set([...extra, ...deckC.cards.map((id) => cardById.get(id)!)])];
          out.splice(di, 1, deckOfCond(cs));
          for (const n of named) out.splice(out.indexOf(n), 1);
        }
      }
      // 大会のデッキタイプ（「メガルカリオexデッキ」）と、そのデッキに入っているカードの名前は、名前で絞らない
      const arch = out.find((c): c is Extract<Cond, { kind: "deck" }> => c.kind === "deck");
      if (arch)
        for (const n of out.filter((c): c is Extract<Cond, { kind: "name" }> => c.kind === "name" && !c.ids))
          if (arch.archs.some((a) => archById.get(a)?.cards.some((x) => haystack.get(x.id)?.name.includes(n.name)))) out.splice(out.indexOf(n), 1);
    }
    // 辞書の言葉そのものがカード名の一部（「フィールド」→ フィールドブロアー、「field」→ Field Blower）:
    // 言葉1つだけで探したとき、辞書の意味（スタジアム）だけでなく、その言葉を名前に含むカードも先頭に出す（名前のカードはほかの条件で絞らない）
    //   打ちかけの名前の一部が辞書・ワザ名として読まれたとき（「ギギギア」の「ギア」→ グッズ、「ハリテ」→ ワザ「はりて」、「いにしえの闘技」の「闘技」）も同じ。
    //   言葉の一部だけで作った名前の条件（「名前に『いにしえの』」）は、まるごとの名前に置き換える
    if (!out.some((c) => c.kind === "deck" || c.kind === "partner")) {
      // 日本語の名前は、伸ばす音・小さい字も区別して比べる（「ドロー」をドロバンコの「ドロ」に当てない、「エネ」をジェネレーターに当てない）
      const ja = normalize(query).replace(/ /g, "");
      const sj = strictKey(query);
      const en = enKey(query).trim();
      const single = !/\s/.test(query.trim());
      const reEn = en.length >= 3 && /^[a-z0-9 ]+$/.test(en) ? new RegExp(`(?<![a-z0-9])${esc(en)}`) : undefined;
      const useJa = single && [...sj].length >= 2 && !/^[a-z0-9]+$/.test(sj);
      const named = data.cards.filter((c) => (useJa && strictNames.get(c.id)!.includes(sj)) || (reEn && reEn.test(haystack.get(c.id)!.nameEn)));
      const names = new Set(named.map((c) => c.nameEn));
      const w = useJa && named.some((c) => strictNames.get(c.id)!.includes(sj)) ? ja : en;
      const plain = (c: Cond): c is Extract<Cond, { kind: "name" }> => c.kind === "name" && !c.ids && !c.pin;
      const same = out.find((c): c is Extract<Cond, { kind: "name" }> => plain(c) && c.name === w);
      if (names.size && names.size <= 60 && same && out.length > 1) same.pin = true; // まるごとの名前とほかの条件（「ギギギア」→ 名前＋グッズ）は、名前のカードを先頭に
      else if (names.size && names.size <= 60 && !out.some((c) => plain(c) && (c.name === w || c.name.includes(w)))) {
        for (const c of out.filter((c): c is Extract<Cond, { kind: "name" }> => plain(c) && w.includes(c.name))) out.splice(out.indexOf(c), 1);
        out.push({ id: `name:${w}`, kind: "name", name: w, ids: named.map((c) => c.id), pin: true, label: `名前に「${useJa ? query.trim() : w}」`, en: `Name contains "${w}"`, weight: 3 });
      }
    }
    // 英語のパック名の打ちかけ（「Fanta」→ Fantastical Parade）: 読めなかった言葉1つだけで、カード名にも無く、
    // 頭が合うパックが1つだけなら、そのパック
    if (out.length === 1 && out[0].kind === "text" && !out[0].read) {
      const w = enKey(query).trim();
      const sets = /^[a-z]{4,}$/.test(w) ? setNames.filter((x) => x.en.startsWith(w)) : [];
      if (sets.length === 1 && !data.cards.some((c) => haystack.get(c.id)!.nameEn.includes(w))) out.splice(0, 1, setCond(sets[0].s));
    }
    // 読める条件が1つも無いとき（「コトハ」→「こと」「は」がどちらも読み飛ばす言葉、「エ」1文字）: 全カードを出さない。
    // 名前にその言葉を含むカード（無ければ0件）。英字1〜2文字（「p」）は打っている途中かもしれないので広げない
    if (!out.length && query.trim() && !/^[a-z0-9 ]{1,2}$/i.test(query.trim())) {
      const sj = strictKey(query);
      const en = enKey(query).trim();
      const ids = data.cards.filter((c) => strictNames.get(c.id)!.includes(sj) || (!!en && haystack.get(c.id)!.nameEn.includes(en))).map((c) => c.id);
      out.push({ id: `name:${sj}`, kind: "name", name: sj, ids, label: `名前に「${query.trim()}」`, en: `Name contains "${query.trim()}"`, weight: 3 });
    }
    const unread = [...new Set([...out.flatMap((c) => (c.kind === "text" && !c.read ? [c.term] : [])), ...dropped])].filter((w) => !exactNames.has(w));
    return { conds: out, unread };
  }

  /** 条件でカードを絞り込み、並べる */
  function run(conds: Cond[], limit = 50): Hit[] {
    const of = <K extends Cond["kind"]>(k: K) => conds.filter((c): c is Extract<Cond, { kind: K }> => c.kind === k);
    const types = of("type"), kinds = of("cardKind"), stages = of("stage"), rules = of("rule"), groups = of("group");
    const slot = of("slot")[0]?.value;
    const atk = { cost: of("cost"), costTyped: of("costTyped"), costHas: of("costHas"), costTotal: of("costTotal"), damage: of("damage") };
    const atkConds = [...atk.cost, ...atk.costTyped, ...atk.costHas, ...atk.costTotal, ...atk.damage];
    const nums = [...of("hp"), ...of("retreat")];
    const weak = of("weakness");
    const soft = conds.filter((c) => c.kind === "tag" || c.kind === "variable");
    const texts = of("text"), nameConds = of("name");
    // ほかの条件と一緒に出す名前（pin）は、当たらなくても除外しない。当たったカードはほかの条件で絞らず、先頭に置く。
    // ほかの条件を外したときは、ふつうの名前と同じ
    const others = conds.filter((c) => !(c.kind === "name" && c.pin));
    const needNames = nameConds.filter((n) => !n.pin || !others.length);
    const nameHit = (card: AppCard, h: { name: string; nameEn: string }, n: Extract<Cond, { kind: "name" }>) =>
      n.ids ? n.ids.includes(card.id) : h.name.includes(n.name) || h.nameEn.includes(n.name);
    const decks = of("deck"), partnerConds = of("partner"), metaCond = of("meta")[0], latestCond = of("latest")[0], setConds = of("set");
    const sortBy = of("sort");
    // デッキタイプ: カードごとの、そのデッキへの採用率（いちばん高いもの）
    const deckRate = new Map<string, number>();
    for (const d of decks) for (const id of d.archs) for (const c of archById.get(id)?.cards ?? []) if (c.rate >= 0.15) deckRate.set(c.id, Math.max(deckRate.get(c.id) ?? 0, c.rate));
    const partnerMaps = partnerConds.map((p) => ({ cond: p, map: partnerScores(p.cards, p.deck) }));
    const coreDeck = (() => {
      const p = partnerConds.find((x) => x.deck && coreOf(x.cards).length);
      return p && { cards: p.cards, rates: coreRates(p.cards)! };
    })();

    const hits: Hit[] = [];
    for (const card of data.cards) {
      const h = haystack.get(card.id)!;
      // 検索の言葉がタイプ・進化・ex・グループやタグになったとき、それに当てはまらなくても、
      // カードの文にその言葉があれば当てる（「2進化 サポート」→ 2進化ポケモンについて書いてあるサポート）。少し下に並べる
      // 進化の段階は、言葉の後ろの「の」「ポケモン」を外して探す（「2進化のサポート」→ 文に「2進化」とあるサポート）
      const inText = (c: Cond) => !!c.word && h.ja.includes(c.kind === "stage" ? c.word.replace(/(?:ぽけもん)?の$/, "") : c.word);
      let byText = 0;
      const hard = <C extends Cond>(cs: C[], ok: (c: C) => boolean) => {
        if (!cs.length || cs.some(ok)) return true;
        if (!cs.some(inText)) return false;
        byText++;
        return true;
      };
      // ハード条件（同じ種類の条件どうしは OR）
      const pinned = others.length > 0 && nameConds.some((n) => n.pin && nameHit(card, h, n));
      // カードの種類（サポート・グッズ…）は、ほかのカードの文にもよく出てくるので、文では当てない
      // 「グッズ」で探したときは、ポケモンのどうぐ（グッズとは別の種類）も、グッズの後ろに並べて出す（探しているものに近いので）
      const toolAsItem = card.kind === "tool" && kinds.some((k) => k.value === "item") && !kinds.some((k) => k.value === "tool");
      // 「ワザ」はポケモンのワザ。ただし「〜どうぐ」「〜グッズ」のようにトレーナーズを指定したときは、その効果を見る
      const trainerAsked = kinds.length > 0 && kinds.every((k) => k.value !== "pokemon");
      const okAttacks = atkConds.length ? card.attacks.filter((a) => atkConds.every((c) => attackOk(a, c))) : card.attacks;
      // 「HP最大」「火力最大」: その数字があるものだけを、大きい（小さい）順に
      // ダメージは効果で増える分・効果で与えるダメージも入れた最大で並べる（sortDamage）
      const sortVal = (s: Extract<Cond, { kind: "sort" }>) => (s.by === "hp" ? card.hp : card.sortDamage || undefined);
      if (!pinned) {
        if (!hard(types, (t) => card.type === t.type || card.type2 === t.type || card.typeRefs.includes(t.type))) continue;
        if (kinds.length && !toolAsItem && !kinds.some((k) => (k.value === "trainer" ? card.kind !== "pokemon" : card.kind === k.value))) continue;
        if (!hard(stages, (s) => (s.value === "evolved" ? card.stage === "stage1" || card.stage === "stage2" : card.stage === s.value))) continue;
        if (!hard(rules, (r) => ruleOk(card, r.value))) continue;
        if (!hard(groups, (g) => card.groups.includes(g.value))) continue;
        if (weak.length && !weak.some((w) => card.weakness === w.type)) continue;
        if (!nums.every((c) => cmp(c.kind === "hp" ? card.hp : card.retreat, c.op, c.n))) continue;
        if (slot === "ability" && !card.ability) continue;
        if (slot === "attack" && !card.attacks.length && !trainerAsked) continue;
        if (atkConds.length && !okAttacks.length) continue;
        // 実際の使われ方（デッキタイプ・相性・採用率）もハード条件。満たしたら点を足す
        if (decks.length && !deckRate.has(card.id)) continue;
        if (partnerMaps.some((p) => !p.map.has(card.id))) continue;
        if (metaCond && (usage[card.id] ?? 0) < 0.01) continue;
        if (latestCond && !latest.ids.has(card.id)) continue;
        if (setConds.length && !setConds.some((s) => card.prints.some((p) => p.set === s.code))) continue;
        if (sortBy.some((s) => sortVal(s) === undefined)) continue;
      }
      let useScore = pinned ? 10 : 0; // 名前で先頭に置くカード
      for (const s of sortBy) useScore += s.desc ? (sortVal(s) ?? 0) / 100 : (400 - (sortVal(s) ?? 400)) / 100;
      if (decks.length) useScore += 4 * (deckRate.get(card.id) ?? 0);
      for (const p of partnerMaps) useScore += p.cond.deck ? (p.map.get(card.id) ?? 0) : Math.min(4, p.map.get(card.id) ?? 0); // 「〇〇デッキ」は、その並び（主役が先頭）
      if (metaCond) useScore += Math.min(4, 8 * (usage[card.id] ?? 0));

      // ソフト条件: ワザ・特性ごとに数え、同じワザ内でそろうと加点
      const effects = effectsOf(card).filter((e) => !slot || e.slot === slot || (e.slot === "text" && slot === "attack" && card.kind !== "pokemon"));
      const matched = new Set<string>();
      const effectNames = new Map<string, string>(); // 日本語名 → 英語名
      let score = useScore - 0.5 * byText - (toolAsItem ? 0.5 : 0);
      const best = new Map<string, number>();
      for (const e of effects) {
        let local = 0;
        let count = 0;
        for (const c of soft) {
          const w = softScore(e, c);
          if (!w) continue;
          local += w;
          count++;
          best.set(c.id, Math.max(best.get(c.id) ?? 0, w));
        }
        if (count && atkConds.length && e.slot === "attack" && okAttacks.includes(e as never)) count++;
        if (count >= 2) score += 0.5 * (count - 1);
        if (count) effectNames.set(e.nameJa ?? e.nameEn ?? "効果", e.nameEn ?? e.nameJa ?? "Effect");
        void local;
      }
      for (const [id, w] of best) {
        score += w;
        matched.add(id);
      }
      // タグが付いていなくても、カードの文にその言葉があれば当てる（全文検索と同じ重さ）
      // ワザ・特性を指定したときは、その文だけを見る
      let slotText: string | undefined;
      const inEffects = (c: Cond) =>
        !slot ? inText(c) : !!c.word && (slotText ??= normalize(effects.map((e) => `${e.nameJa ?? ""} ${e.textJa ?? ""}`).join(" ")).replace(/ /g, "")).includes(c.word);
      for (const c of soft) {
        if (best.has(c.id) || !inEffects(c)) continue;
        score += 0.4;
        matched.add(c.id);
      }
      // 効果で探したとき、同じくらい当てはまるなら大会でよく使われている（採用率1%以上の）カードを少し上に
      if (best.size && (usage[card.id] ?? 0) >= 0.01) score += Math.min(0.1, usage[card.id]);
      if (!pinned && soft.length && !matched.size && !needNames.length && !texts.length) continue;

      for (const n of nameConds) {
        if (nameHit(card, h, n)) {
          // 名前で探したときも、大会でよく使われているものを少し上に（hakase → 博士の研究が先）
          score += (n.weight ?? 3) + Math.min(0.1, usage[card.id] ?? 0);
          // 名前がぴったり同じカードを、名前の一部に含むカード（「カイ」→ カイリュー）より先に
          if (!n.ids && h.name === n.name) score += 0.5;
          matched.add(n.id);
          // ワザ名・特性名で探したときは、そのワザ・特性の名前を結果に出す
          if (n.id.startsWith("effect:"))
            for (const e of effectsOf(card)) if (e.nameJa && normalize(e.nameJa).replace(/ /g, "").includes(n.name) || (e.nameEn && enKey(e.nameEn) === n.name)) effectNames.set(e.nameJa ?? e.nameEn ?? "", e.nameEn ?? e.nameJa ?? "");
        }
        // 効果文でそのカードを名指ししている（タケシ「イワーク」）。持っているカードより下に
        else if (!n.ids && quoted.get(card.id)?.[/^[a-z0-9 ]+$/.test(n.name) ? "en" : "ja"].some((x) => x.includes(n.name))) {
          score += 1.5;
          matched.add(n.id);
        }
      }
      for (const t of texts) {
        if (h.ja.includes(t.term)) score += 0.4;
        else if (h.en.includes(t.term)) score += 0.2;
        else continue;
        matched.add(t.id);
      }
      // ソフト条件・名前・全文のどれかを指定したのに、何も当たらなければ除外
      if ((soft.length || needNames.length || texts.length) && !matched.size) continue;
      for (const c of conds) if (!["tag", "variable", "name", "text"].includes(c.kind)) matched.add(c.id);
      if (atkConds.length) for (const a of okAttacks) effectNames.set(a.nameJa ?? a.nameEn ?? "", a.nameEn ?? a.nameJa ?? "");
      // 「〇〇デッキ」（大会のおすすめ上位から）: そのデッキたちでの採用率
      const coreRate = coreDeck && !coreDeck.cards.includes(card.id) ? coreDeck.rates.get(card.id) : undefined;
      const note = decks.length ? `採用率 ${Math.round(deckRate.get(card.id)! * 100)}%` : coreRate !== undefined ? `採用率 ${Math.round(coreRate * 100)}%` : metaCond ? `大会で ${((usage[card.id] ?? 0) * 100).toFixed(1)}%` : undefined;
      const noteEn = decks.length ? `In ${Math.round(deckRate.get(card.id)! * 100)}% of lists` : coreRate !== undefined ? `In ${Math.round(coreRate * 100)}% of lists` : metaCond ? `${((usage[card.id] ?? 0) * 100).toFixed(1)}% in tournaments` : undefined;
      const print = latestCond ? latest.prints.get(card.id) : undefined;
      hits.push({ card, score, ...(print ? { print } : {}), ...(byText || toolAsItem ? { loose: true } : {}), matched: [...matched], effects: [...effectNames.keys()].filter(Boolean), effectsEn: [...effectNames.values()].filter(Boolean), ...(note ? { note, noteEn } : {}) });
    }
    // 「最新のカード」では、新しいパックのカード（再録を含む）が先頭、いま配っているプロモはその後ろに
    // 実装予定のカード（次の新パック）・いちばん新しいパックのカードは先頭に（プロモはその後ろ）
    const rank = (h: Hit) => (latestCond && (h.card.upcoming || latest.main.has(h.card.id)) ? 0 : 1);
    hits.sort((a, b) => rank(a) - rank(b) || b.score - a.score || order(a.card) - order(b.card));
    return hits.slice(0, limit);
  }

  /** タグの表示名（言語に合わせて） */
  const tagLabel = (id: string, lang: "ja" | "en") => (lang === "en" ? tagEn : tagJa).get(id) ?? id;
  return { parse, explain, run, search: (q: string, limit?: number) => run(parse(q), limit), tagJa, tagLabel };
}

export type Engine = ReturnType<typeof createEngine>;

export function effectsOf(c: AppCard): AppEffect[] {
  return [...(c.ability ? [c.ability] : []), ...c.attacks, ...(c.text ? [c.text] : [])];
}

function ruleOk(card: AppCard, r: Rule | "any_ex" | "not_ex") {
  if (r === "any_ex") return card.rule !== "normal";
  if (r === "not_ex") return card.kind === "pokemon" && card.rule === "normal";
  return card.rule === r;
}

function attackOk(a: AppCard["attacks"][number], c: Cond): boolean {
  switch (c.kind) {
    case "cost": return (a.cost[c.type] ?? 0) === c.n;
    case "costTyped": return a.costTyped === c.n;
    case "costHas": return (a.cost[c.type] ?? 0) > 0;
    case "costTotal": return cmp(a.costTotal, c.op, c.n);
    // 「〇〇ダメージ以上」は、効果で増える分・効果で与えるダメージも入れた最大で見る
    case "damage": return cmp(c.base ? a.damage : (a.maxDamage ?? a.damage), c.op, c.n);
    default: return true;
  }
}

// タグは親タグ指定で子タグも一致（ただし重みを下げる）
function softScore(e: AppEffect, c: Cond): number {
  const w = c.weight ?? 1;
  if (c.kind === "variable") return "damageVariable" in e && (e as { damageVariable: boolean }).damageVariable ? w : 0;
  if (c.kind !== "tag") return 0;
  if (e.tags.includes(c.tag)) return w;
  if (e.tags.some((t) => t.startsWith(c.tag + "."))) return w * 0.7;
  return 0;
}

// 同点のときの並び: ポケモン → トレーナーズ、収録順
const KIND_ORDER: Record<CardKind, number> = { pokemon: 0, supporter: 1, item: 2, tool: 3, stadium: 4, fossil: 5 };
const order = (c: AppCard) => KIND_ORDER[c.kind] * 1e5 + (c.prints.length ? 0 : 0);
