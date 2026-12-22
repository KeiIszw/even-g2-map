"""Even Hub のストアアイコン（24x24・1bit）を生成する。

仕様の根拠: https://hub.evenrealities.com/docs/build/design-guidelines
  - 24x24 px・1bit モノクロ（灰色・アンチエイリアスなし）
  - 点灯画素はすべて 2x2 ブロックの一部（実質 12x12 の解像度）
  - 余白を取らず端まで使う
このため 12x12 のセル図を拡大して描く。セル図は、Developer Portal のエディタへ
手で写す時の下絵にもなる。

実行: python3 make_icon.py（Pillow が必要。どのフォルダからでも可）
出力: このファイルと同じフォルダの icon-24.png（提出用）と icon-preview.png（確認用）
"""
from pathlib import Path

from PIL import Image

# 12x12 のセル図。'#' が点灯。地図アプリの現在地を示すナビ矢印。
# 審査では一目で読める形が求められるため、題材は 1 つに絞り、塗りつぶしで描く。
ICON_CELLS = [
    ".....##.....",
    ".....##.....",
    "....####....",
    "....####....",
    "...######...",
    "...######...",
    "..########..",
    "..########..",
    ".##########.",
    ".####..####.",
    "###......###",
    "##........##",
]
CELL_PX = 2  # 1 セル = 2x2 px（Even Hub の 2x2 ブロック規則）
PREVIEW_CELL_PX = 40


def render(cells: list[str], cell_px: int) -> Image.Image:
    """セル図を、1 セルあたり cell_px 四方の 1bit 画像にする。"""
    assert len(cells) == 12 and all(len(row) == 12 for row in cells), "12x12 ではありません"
    assert set("".join(cells)) <= {"#", "."}, "'#' と '.' 以外の文字があります"
    image = Image.new("1", (12, 12))
    image.putdata([255 if cell == "#" else 0 for row in cells for cell in row])
    return image.resize((12 * cell_px, 12 * cell_px), Image.Resampling.NEAREST)


if __name__ == "__main__":
    out_dir = Path(__file__).resolve().parent
    render(ICON_CELLS, CELL_PX).save(out_dir / "icon-24.png")
    render(ICON_CELLS, PREVIEW_CELL_PX).save(out_dir / "icon-preview.png")
