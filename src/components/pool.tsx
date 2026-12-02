// カード一覧まわりの部品: ツールバー、グリッド、並べ替え・絞り込みシート、右下の丸ボタン
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAddToDeck, useData } from "../context.tsx";
import { activeCount, EMPTY_FILTERS, matchFilters, RARITIES, SORTS, sortHits, usePool, type Filters, type SortKey } from "../pool.ts";
import { SCORED_KINDS, type Cond, type Hit } from "../search/engine.ts";
import { typesOf, type AppCard, type CardGroup, type CardKind, type EnergyType, type Rule, type Stage } from "../types.ts";
import { cardName, effectName, groupName, kindName, setName, stageName, tagName, useLang, useT } from "../i18n.ts";
import { openCard } from "../detail.ts";
import { useDecks, useEditTarget, useFavorites, useLists, useViewed, VIEWED_MAX } from "../store.ts";
import { countOf } from "../lists.ts";
import { Chip, EnergyIcon, IconHeart, IconHistory, IconSearch, IconSort, PoolCard, Pressable, Sheet, Thumb } from "./ui.tsx";

const TYPES: EnergyType[] = ["grass", "fire", "water", "lightning", "psychic", "fighting", "darkness", "metal", "dragon", "colorless"];
const KINDS: CardKind[] = ["pokemon", "supporter", "item", "tool", "stadium", "fossil"];
const STAGES: Stage[] = ["basic", "stage1", "stage2"];
const RULES: [Rule, string, string][] = [["normal", "通常", "Regular"], ["ex", "ex", "ex"], ["mega_ex", "メガシンカex", "Mega ex"]];
const GROUPS: CardGroup[] = ["baby", "ultra_beast", "ancient", "future", "team_rocket"];
const HP_STEPS = Array.from({ length: 23 }, (_, i) => 30 + i * 10);
const DMG_STEPS = [30, 50, 70, 90, 100, 120, 150, 180, 200];

/** 検索文＋絞り込み＋並べ替えを通した一覧 */
export function usePoolResults(conds: Cond[]) {
  const { engine } = useData();
  const { filters, sort, desc, favOnly } = usePool();
  const favs = useFavorites((s) => s.ids);
  const { data } = useData();
  const lang = useLang();
  const scored = conds.some((c) => SCORED_KINDS.includes(c.kind));
  // 「〇〇デッキ」「〇〇と相性がいい」「大会でよく使われる」は、図鑑順より関係の深い順のほうが役に立つ
  const usageFirst = conds.some((c) => c.kind === "deck" || c.kind === "partner" || c.kind === "meta");
  return useMemo(() => {
    // お気に入りを開いているときは、お気に入りの中から探す
    const fav = favOnly ? new Set(favs) : undefined;
    const raw: Hit[] = engine.run(conds, Infinity).filter((h) => (!fav || fav.has(h.card.id)) && matchFilters(h.card, filters));
    // 一致度順でも、検索文で一致度が付かないときは図鑑順。他の並びでは一致したもの全部を並べ替える
    const key: SortKey = sort === "score" && !scored ? "order" : sort;
    const sorted0 = sortHits(raw, key, key === sort ? desc : key === "score", data.meta?.usage, lang);
    // 一致度順の代わりに図鑑順にしたときも、ゆるく当たったもの（「グッズ」で探したどうぐなど）は後ろに
    const sorted1 = key !== sort ? [...sorted0.filter((h) => !h.loose), ...sorted0.filter((h) => h.loose)] : sorted0;
    // 「最新のカード」: 実装予定のカード（次の新パック）を先頭に、新しい絵柄だけ追加された前からあるカード（新しい絵柄で見せるもの）はいちばん後ろに
    const latest = conds.some((c) => c.kind === "latest");
    const rank = (h: Hit) => (h.print ? 2 : latest && h.card.upcoming ? 0 : 1);
    const sorted = [0, 1, 2].flatMap((r) => sorted1.filter((h) => rank(h) === r));
    // 一致度順で切るのは、弱い一致（いちばん良い一致の半分未満）だけ。強く一致したものは50件を超えても全部出す
    const strong = key === "score" && !usageFirst ? sorted.filter((h) => h.score >= (sorted[0]?.score ?? 0) * 0.5) : sorted;
    return { hits: key === "score" && !usageFirst ? (strong.length > 50 ? strong : sorted.slice(0, 50)) : sorted, scored, total: raw.length };
  }, [engine, conds, filters, sort, desc, scored, usageFirst, favOnly, favs, data, lang]);
}

/** n/20・お気に入り・カードの大きさ・虫めがね（PCでは並べ替え・絞り込みも）のバー */
export function PoolToolbar({ left, searchOpen, onSearch, filter, history }: { left: ReactNode; searchOpen?: boolean; onSearch?: () => void; filter?: boolean; history?: boolean }) {
  const { columns, setColumns, favOnly, setFavOnly } = usePool();
  const [viewedOpen, setViewedOpen] = useState(false);
  const nFav = useFavorites((s) => s.ids.length);
  const t = useT();
  const seg = (on: boolean) => `flex h-7 w-8 items-center justify-center rounded-full transition ${on ? "bg-raised text-accent shadow" : "text-muted"}`;
  return (
    <div className="neu flex items-center gap-2 rounded-2xl px-2.5 py-1.5">
      <div className="neu-in flex items-center gap-1.5 rounded-full px-3 py-0.5 text-sm font-extrabold">{left}</div>
      <div className="flex-1" />
      <button
        type="button"
        onClick={() => setFavOnly(!favOnly)}
        aria-pressed={favOnly}
        title={t("お気に入り", "Favorites")}
        className={`flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-extrabold transition ${favOnly ? "bg-fav-soft text-danger shadow-[inset_0_1px_3px_rgb(229_86_106/0.25)]" : "neu-sm neu-press text-muted"}`}
      >
        <IconHeart filled={favOnly} className="h-4 w-4" />
        {t("お気に入り", "Favorites")}{nFav > 0 && <span className="tabular-nums">{nFav}</span>}
      </button>
      <div className="neu-in flex rounded-full p-0.5" role="group" aria-label={t("カードの大きさ", "Card size")}>
        <button type="button" onClick={() => (captureAnchors(), setColumns(3))} aria-pressed={columns === 3} title={t("カードを大きく", "Larger cards")} aria-label={t("カードを大きく", "Larger cards")} className={seg(columns === 3)}>
          <IconCardsLarge />
        </button>
        <button type="button" onClick={() => (captureAnchors(), setColumns(5))} aria-pressed={columns === 5} title={t("カードを小さく", "Smaller cards")} aria-label={t("カードを小さく", "Smaller cards")} className={seg(columns === 5)}>
          <IconCardsSmall />
        </button>
      </div>
      {/* PC: スマホの右下の丸ボタンの代わりに、見たカードの履歴をここから開く */}
      {history && (
        <button type="button" onClick={() => setViewedOpen(true)} aria-label={t("見たカード", "Viewed cards")} title={t("見たカード", "Viewed cards")} className="neu-sm neu-press flex h-8 w-8 items-center justify-center rounded-full text-sky">
          <span className="scale-75">
            <IconHistory />
          </span>
        </button>
      )}
      {filter && (
        <>
          <span className="h-6 w-px bg-line" />
          <FilterButton />
        </>
      )}
      {onSearch && (
        <>
          <span className="h-6 w-px bg-line" />
          <button type="button" onClick={onSearch} aria-label={t("検索", "Search")} aria-pressed={searchOpen} className={`flex h-8 w-8 items-center justify-center rounded-full ${searchOpen ? "neu-in text-accent" : "text-muted"}`}>
            <IconSearch className="h-6 w-6 fill-none stroke-current stroke-[2.4]" />
          </button>
        </>
      )}
      {history && <ViewedSheet open={viewedOpen} onClose={() => setViewedOpen(false)} closeOnOpen />}
    </div>
  );
}

// カードの大きさのアイコン（大きいカード2枚 / 小さいカード6枚）
const IconCardsLarge = () => (
  <svg viewBox="0 0 20 20" className="h-4 w-4 fill-current" aria-hidden>
    <rect x="2" y="2.5" width="7" height="10" rx="1.4" />
    <rect x="11" y="2.5" width="7" height="10" rx="1.4" />
    <rect x="2" y="14.5" width="7" height="3" rx="1" opacity=".45" />
    <rect x="11" y="14.5" width="7" height="3" rx="1" opacity=".45" />
  </svg>
);
const IconCardsSmall = () => (
  <svg viewBox="0 0 20 20" className="h-4 w-4 fill-current" aria-hidden>
    {[1.5, 7.5, 13.5].flatMap((x) => [2.5, 11].map((y) => <rect key={`${x}-${y}`} x={x} y={y} width="5" height="6.5" rx="1" />))}
  </svg>
);

/** お気に入りの中で、そのままデッキに出し入れする小さな −／＋（リストを編集している間は、そのリスト） */
function QuickAdd({ card }: { card: AppCard }) {
  const target = useEditTarget((s) => s.list);
  const removeOne = useLists((s) => s.removeOne);
  const listCount = useLists((s) => (target ? countOf(s.lists.find((l) => l.id === target.id)?.items ?? [], target.side, card) : 0));
  const addToDeck = useAddToDeck();
  const deckId = useDecks((s) => s.currentId ?? s.decks[0]?.id);
  const count = useDecks((s) => s.decks.find((d) => d.id === deckId)?.cards.filter((id) => id === card.id).length ?? 0);
  const removeCard = useDecks((s) => s.removeCard);
  const lang = useLang();
  const t = useT();
  const nm = cardName(card, lang);
  const b = "flex h-7 flex-1 items-center justify-center rounded-full text-base font-extrabold leading-none disabled:opacity-35";
  return (
    <div className="mt-1 flex items-center gap-1">
      <button
        type="button"
        aria-label={t(`${nm}を1枚外す`, `Remove one ${nm}`)}
        disabled={target ? !listCount : !count}
        onClick={() => (target ? removeOne(target.id, target.side, card.prints.map((p) => p.id)) : deckId && removeCard(deckId, card.id))}
        className={`neu-sm neu-press text-muted ${b}`}
      >
        −
      </button>
      <button type="button" aria-label={target ? t(`${nm}をリストに追加`, `Add ${nm} to list`) : t(`${nm}をデッキに追加`, `Add ${nm} to deck`)} onClick={() => addToDeck(card)} className={`btn-ok ${b}`}>
        ＋
      </button>
    </div>
  );
}

/** 検索文の入力欄と、一致した条件のチップ（タップで外す） */
export function QueryBox({ value, onChange, onSubmit, conds, excluded, onToggle, autoFocus, kbd }: { value: string; onChange: (v: string) => void; onSubmit?: (v: string) => void; conds: Cond[]; excluded: Set<string>; onToggle: (id: string) => void; autoFocus?: boolean; kbd?: boolean }) {
  const t = useT();
  const lang = useLang();
  return (
    <div className="space-y-2">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit?.(value);
          (document.activeElement as HTMLElement | null)?.blur();
        }}
        className="neu-in flex items-center gap-2 rounded-full px-4 py-2"
      >
        <IconSearch className="h-5 w-5 shrink-0 fill-none stroke-muted stroke-[2.4]" />
        <input
          type="search"
          enterKeyHint="search"
          autoFocus={autoFocus}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t("例: エネ加速できる炎のカード", "e.g. fire energy acceleration")}
          className="min-w-0 flex-1 bg-transparent text-base font-bold outline-none placeholder:font-medium placeholder:text-muted"
        />
        {value ? (
          <button type="button" onClick={() => onChange("")} className="text-muted" aria-label={t("消す", "Clear")}>
            ✕
          </button>
        ) : (
          // PC: 「/」で検索欄へ（キーの形で出す）
          kbd && <kbd className="rounded-md border border-line px-1.5 text-xs font-bold text-muted">/</kbd>
        )}
      </form>
      {conds.length > 0 && (
        <div className="flex flex-wrap gap-1.5" aria-label={t("一致した条件（タップで外す）", "Matched conditions (tap to remove)")}>
          {conds.map((c) => {
            const off = excluded.has(c.id);
            return (
              <Chip key={c.id} tone={c.kind === "text" ? "text" : "match"} title={off ? t("タップで戻す", "Tap to restore") : t("タップで外す", "Tap to remove")} onClick={() => onToggle(c.id)}>
                <span className={off ? "line-through opacity-50" : ""}>{lang === "en" ? c.en : c.label}</span>
                <span aria-hidden>{off ? "↺" : "×"}</span>
              </Chip>
            );
          })}
        </div>
      )}
    </div>
  );
}

// カードの大きさを変えても、見ていたカード（画面のいちばん上に見えていたもの）が同じ高さに来るようにする。
// 変える直前に、見えているグリッドごとにそのカードと画面上の高さを覚え（captureAnchors）、並び直したあと PoolGrid がそこへスクロールし直す
const anchors = new WeakMap<Element, { id: string; top: number }>();
/** 縦にスクロールする親（無ければページ全体 = null） */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}
function captureAnchors() {
  for (const grid of document.querySelectorAll<HTMLElement>("[data-pool-grid]")) {
    if (!grid.offsetParent) continue; // 隠れているタブのグリッド
    const sc = scrollParent(grid);
    // 上に貼り付いている検索欄・ツールバーの下から見えているところ
    let limit = sc ? sc.getBoundingClientRect().top : 0;
    for (const st of (sc ?? document.body).querySelectorAll<HTMLElement>(".sticky")) {
      const r = st.getBoundingClientRect();
      if (st.offsetParent && r.top <= limit + 2 && r.bottom > limit) limit = r.bottom;
    }
    const cell = [...grid.children].find((c) => c.getBoundingClientRect().bottom > limit + 8) as HTMLElement | undefined;
    if (cell?.dataset.card) anchors.set(grid, { id: cell.dataset.card, top: cell.getBoundingClientRect().top });
  }
}

/** カードのグリッド。下までスクロールすると続きを出す */
export function PoolGrid({ hits, counts, maxed, onTap, footer, wide }: { hits: Hit[]; counts?: Map<string, number>; maxed?: (c: AppCard) => boolean; onTap: (c: AppCard) => void; footer?: (h: Hit) => ReactNode; wide?: boolean }) {
  const { columns, favOnly, setFavOnly } = usePool();
  const addToDeck = useAddToDeck(); // 長押しで今のデッキに追加（タップは詳細）
  const nFav = useFavorites((s) => s.ids.length);
  const t = useT();
  const [shown, setShown] = useState(90);
  const sentinel = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  // カードの大きさを変えたら、見ていたカードが前と同じ高さに来るようにスクロールし直す（captureAnchors）
  useLayoutEffect(() => {
    const el = grid.current;
    const a = el && anchors.get(el);
    if (!el || !a) return;
    anchors.delete(el);
    const cell = el.querySelector<HTMLElement>(`[data-card="${CSS.escape(a.id)}"]`);
    if (!cell) return;
    const delta = cell.getBoundingClientRect().top - a.top;
    const sc = scrollParent(el);
    if (sc) sc.scrollTop += delta;
    else window.scrollBy(0, delta);
  }, [columns]);
  useEffect(() => setShown(90), [hits]);
  // 続きの目印を見張る。出す枚数が変わるたびに見張り直す（目印が出し直されたときや、続きを出してもまだ目印が見えているときも続きを出せるように。
  // 全部出したあとに検索結果が作り直されると、目印が後から出てきて見張られず、90枚で止まっていた）
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setShown((n) => n + 90), { rootMargin: "800px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hits, shown]);
  return (
    <>
      {favOnly && (
        <div className="mb-3 flex items-center gap-2 rounded-2xl bg-fav-soft/70 px-3 py-2 text-xs font-bold text-down">
          <IconHeart filled className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 leading-tight">
            {t("お気に入り", "Favorites")} {hits.length < nFav ? t(`${nFav}枚中 ${hits.length}枚`, `${hits.length} of ${nFav}`) : t(`${nFav}枚`, `${nFav}`)}
            <span className="block text-[10px] font-medium text-fav-muted">{t("−／＋ でそのままデッキに出し入れ", "Use − / ＋ to add or remove from your deck")}</span>
          </span>
          <button type="button" onClick={() => setFavOnly(false)} className="shrink-0 rounded-full bg-raised/80 px-2.5 py-1 text-[11px] font-extrabold">
            {t("すべてのカード", "All cards")}
          </button>
        </div>
      )}
      {favOnly && !nFav && (
        <p className="py-10 text-center text-sm font-bold text-muted">
          {t("お気に入りはまだありません", "No favorites yet")}
        </p>
      )}
      <div
        ref={grid}
        data-pool-grid
        className={wide ? `grid ${columns === 5 ? "gap-2" : "gap-3"}` : `grid ${columns === 5 ? "grid-cols-5 gap-2 sm:grid-cols-7 md:grid-cols-8" : "grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5"}`}
        style={wide ? { gridTemplateColumns: `repeat(auto-fill, minmax(${columns === 5 ? 76 : 116}px, 1fr))` } : undefined}
      >
        {hits.slice(0, shown).map((h) => (
          <div key={h.card.id} data-card={h.card.id}>
            <PoolCard card={h.card} print={h.print ? h.card.prints.find((p) => p.id === h.print) : undefined} count={counts?.get(h.card.id)} maxed={maxed?.(h.card)} compact={columns === 5} onTap={() => onTap(h.card)} onLongPress={() => addToDeck(h.card)} />
            {favOnly ? <QuickAdd card={h.card} /> : footer?.(h)}
          </div>
        ))}
      </div>
      {hits.length > shown && <div ref={sentinel} className="h-10" />}
    </>
  );
}

/** ツールバーに置く並べ替え・絞り込みボタン（PC） */
function FilterButton() {
  const { filters, sort } = usePool();
  const [open, setOpen] = useState(false);
  const n = activeCount(filters);
  const lang = useLang();
  const so = SORTS.find((s) => s.key === sort);
  const label = so && (lang === "en" ? so.en : so.label);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="neu-sm neu-press relative flex items-center gap-1.5 rounded-full py-1.5 pr-3 pl-2 text-xs font-extrabold text-sky">
        <span className="scale-75">
          <IconSort />
        </span>
        <span className="text-ink">{label}</span>
        {n > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1 text-[11px] text-white">{n}</span>}
      </button>
      <SortFilterSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/** 右下の丸ボタン（並べ替え・絞り込み）と、上に戻るボタン */
/** 右下の丸ボタン: 並べ替え・絞り込み（history のときは、その上に「見たカード」の履歴） */
export function PoolFab({ bottom = "bottom-24", history }: { bottom?: string; history?: boolean }) {
  const { filters, sort } = usePool();
  const [open, setOpen] = useState(false);
  const [viewedOpen, setViewedOpen] = useState(false);
  const n = activeCount(filters);
  const t = useT();
  return (
    <>
      <div className={`fixed right-4 z-40 flex flex-col items-center gap-3 ${bottom} pb-[env(safe-area-inset-bottom)]`}>
        {history && (
          <button type="button" onClick={() => setViewedOpen(true)} aria-label={t("見たカード", "Viewed cards")} title={t("見たカード", "Viewed cards")} className="neu neu-press flex h-16 w-16 items-center justify-center rounded-full text-sky">
            <IconHistory />
          </button>
        )}
        <div className="relative">
          <button type="button" onClick={() => setOpen(true)} aria-label={t("並べ替え・絞り込み", "Sort & filter")} className="neu neu-press relative flex h-16 w-16 items-center justify-center rounded-full text-sky">
            <IconSort />
            {(n > 0 || sort !== "score") && <span className="absolute -top-1 -left-1 flex h-6 min-w-6 items-center justify-center rounded-full bg-accent px-1 text-xs font-extrabold text-white">{n || "↕"}</span>}
          </button>
          <button type="button" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })} aria-label={t("いちばん上へ", "Back to top")} className="absolute -top-2 -right-1 flex h-7 w-7 items-center justify-center rounded-full bg-badge text-sm text-white shadow">
            ↑
          </button>
        </div>
      </div>
      <SortFilterSheet open={open} onClose={() => setOpen(false)} />
      {history && <ViewedSheet open={viewedOpen} onClose={() => setViewedOpen(false)} />}
    </>
  );
}

/**
 * 見たカードの履歴（新しい順・100件まで）をリストで。タップで詳細（前・次はこの並び）、長押しでデッキに追加。
 * 詳細はこのシートの上に重ねて開き、閉じるとまた履歴の続きを見られる。
 * 開いている間は並びを止めておく（詳細で見たカードが先頭へ動いて、見ていた場所がずれないように）
 */
function ViewedSheet({ open, onClose, closeOnOpen }: { open: boolean; onClose: () => void; closeOnOpen?: boolean }) {
  const { byId } = useData();
  const clear = useViewed((s) => s.clear);
  const [ids, setIds] = useState<string[]>([]);
  useLayoutEffect(() => {
    if (open) setIds(useViewed.getState().ids);
  }, [open]);
  const addToDeck = useAddToDeck();
  const t = useT();
  const lang = useLang();
  const cards = ids.map((id) => byId.get(id)).filter((c): c is AppCard => !!c);
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={t(`見たカード（${cards.length}）`, `Viewed cards (${cards.length})`)}
      z="z-[48]"
      footer={
        cards.length > 0 && (
          <div className="flex items-center justify-end gap-3">
            <button type="button" onClick={() => {
                if (!confirm(t("見たカードの履歴を消しますか？", "Clear viewed cards?"))) return;
                clear();
                setIds([]);
              }} className="neu-sm neu-press rounded-full px-4 py-2 text-xs font-extrabold text-muted">
              {t("履歴を消す", "Clear")}
            </button>
          </div>
        )
      }
    >
      {cards.length ? (
        <ul className="divide-y divide-line">
          {cards.map((c) => (
            <li key={c.id}>
              <Pressable
                onTap={() => {
                  openCard(c.id, cards.map((x) => x.id));
                  // PC は詳細が真ん中の列に出るので、履歴を閉じて見えるようにする
                  if (closeOnOpen) onClose();
                }}
                onLongPress={() => addToDeck(c)}
                label={cardName(c, lang)}
                className="flex w-full items-center gap-3 py-2 text-left"
              >
                <div className="w-10 shrink-0">
                  <Thumb card={c} className="rounded-[4px]" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {typesOf(c).map((t) => <EnergyIcon key={t} type={t} size="sm" />)}
                    <span className="min-w-0 truncate text-sm font-extrabold">{cardName(c, lang)}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] font-bold text-muted">
                    {[c.kind === "pokemon" ? (c.stage ? stageName(c.stage, lang) : kindName(c.kind, lang)) : kindName(c.kind, lang), c.hp ? `HP ${c.hp}` : "", ...[...(c.ability ? [c.ability] : []), ...c.attacks].map((e) => effectName(e, lang))]
                      .filter(Boolean)
                      .join(" ・ ")}
                  </div>
                </div>
              </Pressable>
            </li>
          ))}
        </ul>
      ) : (
        <p className="py-10 text-center text-sm font-bold text-muted">{t("まだありません", "Nothing yet")}</p>
      )}
    </Sheet>
  );
}

function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="py-3">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-extrabold text-muted">{title}</h3>
        {right}
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </section>
  );
}

function NumSelect({ value, onChange, options, placeholder, suffix }: { value?: number; onChange: (v?: number) => void; options: number[]; placeholder: string; suffix: string }) {
  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} className="neu-in rounded-full px-3 py-1.5 text-sm font-bold outline-none">
      <option value="">{placeholder}</option>
      {options.map((n) => (
        <option key={n} value={n}>
          {n}
          {suffix}
        </option>
      ))}
    </select>
  );
}

/** エネルギーのアイコンを並べて選ぶ（タイプ・ワザに必要なエネ・弱点。どれも同じ大きさ） */
function EnergyToggles({ types, selected, onToggle }: { types: EnergyType[]; selected: EnergyType[]; onToggle: (t: EnergyType) => void }) {
  return types.map((ty) => (
    <button key={ty} type="button" onClick={() => onToggle(ty)} aria-pressed={selected.includes(ty)} className={`rounded-full p-1 ${selected.includes(ty) ? "ring-[3px] ring-accent" : "opacity-60"}`}>
      <EnergyIcon type={ty} size="lg" />
    </button>
  ));
}

export function SortFilterSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { data } = useData();
  const pool = usePool();
  const [f, setF] = useState<Filters>(pool.filters);
  const [sort, setSort] = useState<SortKey>(pool.sort);
  const [desc, setDesc] = useState(pool.desc);
  const [openTag, setOpenTag] = useState<string>();
  const t = useT();
  const lang = useLang();
  useEffect(() => {
    if (open) {
      setF(pool.filters);
      setSort(pool.sort);
      setDesc(pool.desc);
    }
  }, [open]);

  const toggle = <K extends keyof Filters>(key: K, v: Filters[K] extends (infer T)[] ? T : never) =>
    setF((cur) => {
      const list = cur[key] as unknown[];
      return { ...cur, [key]: list.includes(v) ? list.filter((x) => x !== v) : [...list, v] };
    });
  const topTags = data.tags.filter((t) => !t.parent);
  const childTags = (id: string) => data.tags.filter((t) => t.parent === id);
  const sets = [...data.sets].sort((a, b) => (a.code.startsWith("p") ? 1 : 0) - (b.code.startsWith("p") ? 1 : 0) || b.released.localeCompare(a.released));

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={t("並べ替え・絞り込み", "Sort & filter")}
      footer={
        <div className="flex gap-3">
          <button type="button" onClick={() => { setF(EMPTY_FILTERS); setSort("score"); setDesc(true); }} className="neu neu-press flex-1 rounded-full py-3 font-extrabold text-muted">
            {t("リセット", "Reset")}
          </button>
          <button
            type="button"
            onClick={() => {
              pool.setFilters(f);
              pool.setSort(sort, desc);
              onClose();
              window.scrollTo({ top: 0 });
              document.getElementById("pool-column")?.scrollTo({ top: 0 });
            }}
            className="btn-ok flex-[2] rounded-full py-3 text-lg"
          >
            OK
          </button>
        </div>
      }
    >
      <Section
        title={t("並べ替え", "Sort")}
        right={
          <div className="neu-in flex rounded-full p-0.5 text-xs font-bold">
            {[false, true].map((d) => (
              <button key={String(d)} type="button" onClick={() => setDesc(d)} className={`rounded-full px-3 py-1 ${desc === d ? "bg-raised text-accent shadow" : "text-muted"}`}>
                {d ? t("大きい順", "Descending") : t("小さい順", "Ascending")}
              </button>
            ))}
          </div>
        }
      >
        {SORTS.map((s) => (
          <Chip key={s.key} active={sort === s.key} onClick={() => { setSort(s.key); setDesc(s.desc); }}>
            {lang === "en" ? s.en : s.label}
          </Chip>
        ))}
      </Section>

      <Section title={t("タイプ", "Type")}>
        <EnergyToggles types={TYPES} selected={f.types} onToggle={(ty) => toggle("types", ty)} />
      </Section>
      <Section title={t("カードの種類", "Card type")}>
        {KINDS.map((k) => (
          <Chip key={k} active={f.kinds.includes(k)} onClick={() => toggle("kinds", k)}>
            {kindName(k, lang)}
          </Chip>
        ))}
      </Section>
      <Section title={t("進化", "Stage")}>
        {STAGES.map((s) => (
          <Chip key={s} active={f.stages.includes(s)} onClick={() => toggle("stages", s)}>
            {stageName(s, lang)}
          </Chip>
        ))}
      </Section>
      <Section title={t("ルール", "Rule")}>
        {RULES.map(([r, label, en]) => (
          <Chip key={r} active={f.rules.includes(r)} onClick={() => toggle("rules", r)}>
            {lang === "en" ? en : label}
          </Chip>
        ))}
        <span className="mx-1 h-7 w-px bg-line" />
        <Chip active={f.ability === "yes"} onClick={() => setF({ ...f, ability: f.ability === "yes" ? "" : "yes" })}>
          {t("特性あり", "Has Ability")}
        </Chip>
        <Chip active={f.ability === "no"} onClick={() => setF({ ...f, ability: f.ability === "no" ? "" : "no" })}>
          {t("特性なし", "No Ability")}
        </Chip>
      </Section>
      <Section title="HP">
        <NumSelect value={f.hpMin} onChange={(v) => setF({ ...f, hpMin: v })} options={HP_STEPS} placeholder={t("下限なし", "No min")} suffix={t(" 以上", "+")} />
        <span className="self-center text-muted">〜</span>
        <NumSelect value={f.hpMax} onChange={(v) => setF({ ...f, hpMax: v })} options={HP_STEPS} placeholder={t("上限なし", "No max")} suffix={t(" 以下", " or less")} />
      </Section>
      <Section title={t("にげるエネ", "Retreat Cost")}>
        {[0, 1, 2, 3, 4].map((n) => (
          <Chip key={n} active={f.retreat.includes(n)} onClick={() => toggle("retreat", n)}>
            {n === 4 ? t("4以上", "4+") : n}
          </Chip>
        ))}
      </Section>
      <Section title={t("ワザ", "Attacks")}>
        <NumSelect value={f.damageMin} onChange={(v) => setF({ ...f, damageMin: v })} options={DMG_STEPS} placeholder={t("最大ダメージ", "Max damage")} suffix={t(" 以上", "+")} />
        <NumSelect value={f.costMax} onChange={(v) => setF({ ...f, costMax: v })} options={[0, 1, 2, 3, 4]} placeholder={t("ワザのエネ数", "Attack cost")} suffix={t("エネ以下で使える", " Energy or less")} />
      </Section>
      <Section title={t("ワザに必要なエネ", "Attack Energy")}>
        <EnergyToggles types={TYPES.filter((ty) => ty !== "dragon")} selected={f.costTypes} onToggle={(ty) => toggle("costTypes", ty)} />
      </Section>
      <Section title={t("弱点", "Weakness")}>
        <EnergyToggles types={TYPES.filter((ty) => ty !== "dragon" && ty !== "colorless")} selected={f.weakness} onToggle={(ty) => toggle("weakness", ty)} />
      </Section>
      <Section title={t("効果", "Effects")}>
        {topTags.map((tg) => {
          const selected = f.tags.includes(tg.id) || f.tags.some((x) => x.startsWith(tg.id + "."));
          return (
            <Chip key={tg.id} active={selected} onClick={() => setOpenTag(openTag === tg.id ? undefined : tg.id)}>
              {tagName(tg, lang)} {openTag === tg.id ? "▴" : "▾"}
            </Chip>
          );
        })}
        {openTag && (
          <div className="neu-in mt-1 flex w-full flex-wrap gap-1.5 rounded-2xl p-3">
            {[data.tags.find((tg) => tg.id === openTag)!, ...childTags(openTag), ...childTags(openTag).flatMap((c) => childTags(c.id))].map((tg) => (
              <Chip key={tg.id} active={f.tags.includes(tg.id)} onClick={() => toggle("tags", tg.id)}>
                {tg.id === openTag ? t(`${tg.ja}（すべて）`, `${tagName(tg, lang)} (all)`) : tagName(tg, lang)}
              </Chip>
            ))}
          </div>
        )}
      </Section>
      <Section title={t("グループ", "Group")}>
        {GROUPS.map((g) => (
          <Chip key={g} active={f.groups.includes(g)} onClick={() => toggle("groups", g)}>
            {groupName(g, lang)}
          </Chip>
        ))}
      </Section>
      <Section title={t("レアリティ", "Rarity")}>
        {RARITIES.map((r) => (
          <Chip key={r.key} active={f.rarities.includes(r.key)} onClick={() => toggle("rarities", r.key)}>
            {lang === "en" ? r.en ?? r.label : r.label}
          </Chip>
        ))}
      </Section>
      <Section title={t("収録パック", "Expansion")}>
        {sets.map((s) => (
          <Chip key={s.code} active={f.sets.includes(s.code)} onClick={() => toggle("sets", s.code)}>
            {setName(s, lang)}
          </Chip>
        ))}
      </Section>
    </Sheet>
  );
}
