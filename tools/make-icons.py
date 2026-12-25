#!/usr/bin/env python3
"""Kinomi アイコン一式を生成する。

入力:
  assets/icon-master.webp  (1024x1024、高解像度補正済みマスター)
  web/ogp.webp             (1200x630、OGPサムネイル)
出力:
  web/favicon.ico                  (16/32/48)
  web/icons/icon-192.png
  web/icons/icon-512.png
  web/icons/icon-maskable-512.png  (安全領域内に収まるよう余白付き)
  web/apple-touch-icon.png         (180x180)
  web/ogp.png                      (1200x630、OGP互換用PNG)

使い方: python3 tools/make-icons.py   (Pillow が必要)
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MASTER = ROOT / "assets" / "icon-master.webp"
OGP_SRC = ROOT / "web" / "ogp.webp"
WEB = ROOT / "web"
ICONS = WEB / "icons"


def resized(master: Image.Image, size: int) -> Image.Image:
    return master.resize((size, size), Image.LANCZOS)


def main() -> None:
    master = Image.open(MASTER).convert("RGB")
    if master.size != (1024, 1024):
        raise SystemExit(f"icon-master.webp は 1024x1024 想定ですが {master.size} です")
    ICONS.mkdir(parents=True, exist_ok=True)

    # favicon.ico (複数サイズ入り)
    resized(master, 48).save(
        WEB / "favicon.ico", format="ICO", sizes=[(16, 16), (32, 32), (48, 48)]
    )

    # PWA / 通常アイコン
    resized(master, 192).save(ICONS / "icon-192.png")
    resized(master, 512).save(ICONS / "icon-512.png")

    # maskable: 端が切り取られても本体が欠けないよう、
    # 安全領域 (直径80%の円) の内側に収まる 72% サイズで白背景に配置する。
    # マスター自体が白背景なので継ぎ目は出ない。
    canvas = Image.new("RGB", (512, 512), (255, 255, 255))
    inner = round(512 * 0.72)
    offset = (512 - inner) // 2
    canvas.paste(resized(master, inner), (offset, offset))
    canvas.save(ICONS / "icon-maskable-512.png")

    # iOS ホーム画面用
    resized(master, 180).save(WEB / "apple-touch-icon.png")

    # OGP: webp を読めないクローラー向けに PNG 版も用意する
    ogp = Image.open(OGP_SRC).convert("RGB")
    if ogp.size != (1200, 630):
        ogp = ogp.resize((1200, 630), Image.LANCZOS)
    ogp.save(WEB / "ogp.png")

    for path in [
        WEB / "favicon.ico",
        ICONS / "icon-192.png",
        ICONS / "icon-512.png",
        ICONS / "icon-maskable-512.png",
        WEB / "apple-touch-icon.png",
        WEB / "ogp.png",
    ]:
        print(f"{path.relative_to(ROOT)}  {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
