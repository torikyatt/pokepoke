# Serebii のカードごとのページ（fetch.sh が取ったもの）から、カードの情報を JSON にする
#   使い方: python3 -I scripts/serebii/parse.py <保存先> <パックの基本の枚数（「1 / 88」の 88）>
import html, json, os, re, sys

D = sys.argv[1]
TOTAL = sys.argv[2]
TYPE = {"grass": "G", "fire": "R", "water": "W", "lightning": "L", "psychic": "P", "fighting": "F", "darkness": "D", "metal": "M", "dragon": "N", "colorless": "C", "electric": "L", "dark": "D", "steel": "M"}
RAR = {"diamond1": "◊", "diamond2": "◊◊", "diamond3": "◊◊◊", "diamond4": "◊◊◊◊", "star1": "☆", "star2": "☆☆", "star3": "☆☆☆", "shiny1": "✵", "shiny2": "✵✵", "crown": "Crown Rare"}


def clean(x):
    x = re.sub(r"<[^>]+>", " ", x)
    x = html.unescape(x).replace("\\u2212", "\u2212")
    return re.sub(r"\s+", " ", x).strip()


def sentence(t):
    t = t.strip()
    if t and not re.search(r"[.!)\]]$", t):
        t += "."
    return t


out = []
for f in sorted(os.listdir(D)):
    if not re.fullmatch(r"\d+\.shtml", f):
        continue
    s = open(os.path.join(D, f), encoding="latin-1").read()
    s = s.encode("latin-1").decode("utf-8", "replace")
    num = int(f[:3])
    k = s.find('<table class="tcgtable"')
    j = s.find(f"{num} of {TOTAL}", k)
    seg = re.sub(r"\s+", " ", s[k:j + 200])
    c = {"num": num}
    m = re.search(r'<td colspan="2" class="main"><b>(.*?)</b></td>', seg) or re.search(r'<tr> <td><b>(.*?)</b></td>', seg)
    c["name"] = clean(m.group(1))
    m = re.search(r"<b>(\d+) HP", seg)
    if m:
        c["hp"] = int(m.group(1))
        head = seg[m.end():seg.find("</tr>", m.end())]
        c["types"] = [TYPE[t] for t in re.findall(r"image/(\w+)\.png", head) if t in TYPE]
    rar = re.search(r'tcgpocket/image/(\w+)\.png"></td>\s*</tr>\s*<tr><td colspan="3" align="left">Illustration', s[j:j + 600].replace("\n", " "))
    rr = re.findall(r"tcgpocket/image/(\w+)\.png", re.sub(r"\s+", " ", s[j:j + 400]))
    c["rarity"] = RAR.get(rr[0], rr[0]) if rr else None
    rows = re.findall(r'<tr> <td align="center"( width="15%")?>(.*?)</td> <td>(.*?)</td> <td colspan="2" align="center" class="main"><b>(.*?)</b></td> </tr>', seg)
    atks = []
    for _, costh, body, dmg in rows:
        name = clean(re.search(r"<b>(.*?)</b>", body).group(1))
        text = sentence(clean(body.split("<br>", 1)[1]) if "<br>" in body else "")
        if "ability.png" in costh:
            c["ability"] = {"name": name, "text": text}
            continue
        cost = "".join(TYPE[t] for t in re.findall(r"card/image/(\w+)\.png", costh) if t in TYPE)
        d = clean(dmg).replace("×", "x")
        a = {"cost": cost, "name": name}
        if d:
            a["damage"] = d.replace("x", "×")
        if text:
            a["text"] = text
        atks.append(a)
    if atks:
        c["attacks"] = atks
    m = re.search(r"Weakness</b></td> <td>(.*?)</td>", seg)
    if m:
        w = re.findall(r"image/(\w+)\.png", m.group(1))
        c["weakness"] = TYPE.get(w[0]) if w else None
    m = re.search(r"Retreat Cost</b></td> <td colspan=\"3\">(.*?)</tr>", seg)
    if m:
        c["retreat"] = len(re.findall(r"colorless\.png", m.group(1)))
    if "hp" not in c:
        # trainer: kind (from "Other ... Cards" link) and effect text (<p>..</p>; the italic line is the reminder)
        links = re.findall(r'href="/tcgpocket/dex/trainers/(\w+)\.shtml"', s[k - 1500:k])
        c["kind"] = {"tools": "tool", "supporters": "supporter", "stadiums": "stadium", "fossils": "fossil", "items": "item", "trainers": "item"}.get(links[-1] if links else "", None)
        m = re.search(r"<p>(.*?)</p>", seg[seg.find('class="cardinfo"'):])
        c["texts"] = [sentence(" ".join(sentence(clean(x)) for x in re.split(r"<br\s*/?>\s*<br\s*/?>", m.group(1)) if clean(x)))] if m else []
    c["rule_text"] = clean(m.group(1)) if (m := re.search(r'<td align="right">(When [^<]*)', seg)) else None
    out.append(c)
json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
