#!/bin/bash
# Serebii のパックのページと、カードごとのページを取ってくる（robots.txt で許されている。2秒に1回・個人用のUA・取ったものは取り直さない）
#   使い方: scripts/serebii/fetch.sh legendofthesilverocean <保存先>
#   そのあと: python3 -I scripts/serebii/parse.py <保存先> <パックの基本の枚数> > cards.json
set -e
SLUG=$1; OUT=$2
mkdir -p "$OUT"; cd "$OUT"
UA='pokepoke-personal/0.1 (personal, non-commercial deck builder; max 1 req / 2s)'
[ -s index.html ] || { curl -s -A "$UA" -o index.html "https://www.serebii.net/tcgpocket/$SLUG/"; sleep 2; }
grep -o "$SLUG/[0-9]*\.shtml" index.html | sort -u > pages.txt
while read p; do f=$(basename $p); [ -s "$f" ] && continue; curl -s -A "$UA" -o "$f" "https://www.serebii.net/tcgpocket/$p"; sleep 2; done < pages.txt
echo "$(ls [0-9]*.shtml | wc -l) 枚"
