import { lazy, StrictMode, Suspense, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { BottomNav, Logo, Toast } from "./components/ui.tsx";
import { DataContext, useData, type Ctx } from "./context.tsx";
import { loadData } from "./data/load.ts";
import "./index.css";
import { parseHash, scrollPos, useNav, type Tab } from "./nav.ts";
import { DetailDock, DetailNav, DetailSheet } from "./components/detail.tsx";
import { useDetail } from "./detail.ts";
import { Desktop } from "./pages/Desktop.tsx";
import { DeckBuilderPage, DeckListPage, DeckViewPage, SharePage } from "./pages/DeckPage.tsx";
import { SearchPage } from "./pages/SearchPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { ToolRoutes } from "./pages/ToolsPage.tsx";
import { PoolScope } from "./pool.ts";
import { RouteContext, useHash, useRoute } from "./router.ts";
import { createEngine } from "./search/engine.ts";
import { createSynergy } from "./synergy.ts";
import { cardName, siteTitle, useLang, useT } from "./i18n.ts";
import { remapCardIds, useSettings } from "./store.ts";

// iPhone の Safari は viewport の user-scalable=no を無視するので、2本指の拡大（ジェスチャー）も止める
document.addEventListener("gesturestart", (e) => e.preventDefault());

// ダークモード: 設定（自動なら端末の設定）に合わせて <html class="dark"> を付け外しする。最初の1回は index.html の中でも付けている
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const theme = useSettings.getState().theme;
  const dark = theme === "dark" || (theme === "auto" && darkQuery.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#1d232c" : "#e6ecf3");
}
applyTheme();
useSettings.subscribe(applyTheme);
darkQuery.addEventListener("change", applyTheme);

// 本番ビルドでは import.meta.env.DEV が false になり、レビューページは含まれない
const ReviewPage = import.meta.env.DEV ? lazy(() => import("./pages/ReviewPage.tsx")) : null;
const TABS: Tab[] = ["search", "deck", "tools", "settings"];

/** タブのベースの画面 */
function Routes() {
  const { parts } = useRoute();
  switch (parts[0]) {
    case "deck":
      if (!parts[1]) return <DeckListPage />;
      return parts[2] === "edit" ? (
        <PoolScope.Provider value="builder">
          <DeckBuilderPage id={parts[1]} />
        </PoolScope.Provider>
      ) : (
        <DeckViewPage id={parts[1]} />
      );
    case "share":
      return <SharePage code={parts[1] ?? ""} />;
    case "tools":
    case "list":
      return <ToolRoutes parts={parts} />;
    case "settings":
      return <SettingsPage />;
    case "review":
      return ReviewPage ? (
        <Suspense fallback={null}>
          <ReviewPage />
        </Suspense>
      ) : (
        <SettingsPage />
      );
    default:
      return <SearchPage />;
  }
}

// PCは横幅1024px以上（一覧・詳細・デッキを横に並べる）
const wideQuery = window.matchMedia("(min-width: 1024px)");
function useIsDesktop() {
  return useSyncExternalStore(
    (cb) => {
      wideQuery.addEventListener("change", cb);
      return () => wideQuery.removeEventListener("change", cb);
    },
    () => wideQuery.matches,
  );
}

function Shell() {
  const hash = useHash();
  const { active, base, visited, sync } = useNav();
  useLayoutEffect(() => sync(hash), [hash]);

  // タブを切り替えたら、そのタブのスクロール位置に戻す
  useLayoutEffect(() => {
    window.scrollTo(0, scrollPos[active] ?? 0);
  }, [active, base[active]]);
  useEffect(() => {
    const onScroll = () => {
      // 詳細をいっぱいに開いている間は後ろを固定しているので、位置を覚え直さない
      if (document.documentElement.style.overflow !== "hidden") scrollPos[useNav.getState().active] = window.scrollY;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // デッキ・リストの編集中（下のタブを隠し、✓ ボタンで終える）
  const building = (active === "deck" && parseHash(base.deck).parts[2] === "edit") || (active === "tools" && parseHash(base.tools).parts[3] === "edit");
  // ページの下の余白: 下に浮かぶもの（タブ・「最後に見たカード」・半分開いた詳細）に最後の行が隠れず、スクロールで出せるように
  const docked = useDetail((s) => s.stack.length > 0 && !s.open);
  const half = useDetail((s) => s.open && s.snap === "half");
  const bottomPad = half
    ? "calc(47dvh + 1.5rem)" // 半分開いた詳細シート（高さ 94dvh の半分）の上まで
    : building
      ? undefined // デッキ編集は自分で余白を持つ
      : docked
        ? "calc(9.5rem + env(safe-area-inset-bottom))" // 下のタブ＋「最後に見たカード」
        : "6rem";
  return (
    <>
      {TABS.filter((t) => t === active || visited.includes(t)).map((t) => (
        <RouteContext.Provider key={t} value={base[t]}>
          <main hidden={t !== active} className="mx-auto min-h-dvh max-w-5xl" style={{ paddingBottom: bottomPad }}>
            <Routes />
          </main>
        </RouteContext.Provider>
      ))}
      {/* 下のタブやデッキ編集の ✓ ボタンから少し離して浮かせる */}
      <DetailDock bottom={building ? "max(1.5rem, calc(env(safe-area-inset-bottom) + 0.5rem))" : "calc(4.4rem + env(safe-area-inset-bottom))"} />
      {/* 詳細を半分で止めているときは、中身の邪魔にならないよう画面のいちばん下まで下げる */}
      <DetailNav bottom={half ? "max(0.5rem, env(safe-area-inset-bottom))" : building ? "max(1.5rem, calc(env(safe-area-inset-bottom) + 0.5rem))" : "calc(4.4rem + env(safe-area-inset-bottom))"} />
      <DetailSheet />
      <Toast />
      {!building && <BottomNav />}
    </>
  );
}

function Layout() {
  // 表示言語を <html lang> にも反映する（読み上げ・フォント選び・ブラウザの翻訳提案のため）
  const lang = useLang();
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  // タブのタイトル: カード詳細を開いている間は、先頭をカード名にする
  const { byId } = useData();
  const openId = useDetail((s) => (s.open ? s.stack[s.pos] : undefined));
  const openCard = openId ? byId.get(openId) : undefined;
  useEffect(() => {
    document.title = openCard ? `${cardName(openCard, lang)}｜POKÉPOKE INDECKS` : siteTitle(lang);
  }, [openCard, lang]);
  return useIsDesktop() ? <Desktop /> : <Shell />;
}

function App() {
  const [ctx, setCtx] = useState<Ctx>();
  const [error, setError] = useState<string>();
  const t = useT();
  useEffect(() => {
    loadData()
      .then((data) => {
        const synergy = createSynergy(data);
        const byId = new Map(data.cards.map((c) => [c.id, c]));
        // なくなったカードID（ほかのカードにまとまったもの）は、それを収録しているカードへ（保存したデッキ・共有されたデッキが読めるように）
        const alias = new Map<string, string>();
        for (const c of data.cards) for (const p of c.prints) if (!byId.has(p.id)) alias.set(p.id, c.id);
        remapCardIds(alias, new Set(byId.keys()));
        for (const [id, to] of alias) byId.set(id, byId.get(to)!);
        setCtx({ data, engine: createEngine(data, { partners: synergy.partners }), synergy, byId });
      })
      .catch((e) => setError(String(e)));
  }, []);
  if (error)
    return (
      <div className="p-6 text-sm">
        {t("データを読み込めませんでした。新しめのブラウザで開いてください。", "Couldn't load the data. Please use a recent browser.")}
        <pre className="mt-2 text-xs whitespace-pre-wrap text-muted">{error}</pre>
      </div>
    );
  if (!ctx)
    return (
      <div className="flex h-dvh items-center justify-center text-sm text-muted">
        <div className="text-center font-bold">
          <div className="mb-4 flex justify-center">
            <Logo className="text-2xl" />
          </div>
          <div className="mx-auto mb-3 h-8 w-8 animate-spin rounded-full border-4 border-line border-t-accent" />
          {t("カードデータを展開中…", "Unpacking card data…")}
        </div>
      </div>
    );
  return (
    <DataContext.Provider value={ctx}>
      <Layout />
    </DataContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
